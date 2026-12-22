"""Operator-mediated Blob transfers using an existing Azure CLI login."""

import argparse
from contextlib import contextmanager
import datetime as dt
import hashlib
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import uuid


ROOT = Path(__file__).resolve().parents[2]
MODEL = runpy.run_path(str(ROOT / "apps/ai-eta/inference/config.py"))
SHA256 = re.compile(r"[0-9a-f]{64}")
LOCAL_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}\.(dump|joblib)")


class ArtifactError(Exception):
    pass


def identity(kind, version, sha256, size):
    if kind == "model":
        if any(value is not None for value in (version, sha256, size)):
            raise ArtifactError("Model identity is fixed by the reviewed inference configuration.")
        sha256 = MODEL["ARTIFACT_SHA256"]
        size = MODEL["ARTIFACT_SIZE_BYTES"]
        name = f'{MODEL["MODEL_VERSION"]}/{sha256}-{size}.joblib'
        return "models", name, sha256, size

    if kind != "backup" or not version or not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", version):
        raise ArtifactError("Backup version must be a UTC timestamp YYYYMMDDTHHMMSSZ.")
    try:
        dt.datetime.strptime(version, "%Y%m%dT%H%M%SZ")
    except ValueError:
        raise ArtifactError("Invalid backup timestamp.") from None
    if not sha256 or not SHA256.fullmatch(sha256) or type(size) is not int or size <= 0:
        raise ArtifactError("Provide the approved lowercase SHA-256 and positive byte count.")
    return "backups", f"postgres/{version}/{sha256}-{size}.dump", sha256, size


def is_reparse(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def protected_workspace(path):
    path = Path(path)
    if not path.is_absolute() or path.resolve() != path or path.is_relative_to(ROOT):
        raise ArtifactError("Use an existing absolute, canonical workspace outside the repository.")
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or is_reparse(info):
        raise ArtifactError("Workspace must be a real directory.")
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise ArtifactError("Workspace must be owned by the operator with mode 0700.")
    # Windows inherits the DACL from this directory. Confirm it is private before use.
    return path


def local_artifact(workspace, name, kind):
    suffix = ".dump" if kind == "backup" else ".joblib"
    if not LOCAL_NAME.fullmatch(name) or not name.endswith(suffix):
        raise ArtifactError("Use a simple artifact filename with the expected extension.")
    # Reserved DOS device basenames are unsafe even when followed by an extension.
    if re.fullmatch(r"(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])", Path(name).stem):
        raise ArtifactError("Reserved local filename.")
    return workspace / name


def verify(path, sha256, size):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or is_reparse(info) or info.st_size != size:
        raise ArtifactError("Artifact is not a regular file of the approved size.")
    with path.open("rb") as source:
        actual = hashlib.file_digest(source, "sha256").hexdigest()
    if actual != sha256:
        raise ArtifactError("Artifact SHA-256 differs from the approved identity.")


def _remove_stage(stage):
    operation = "rmtree"

    def onerror(func, path, exc_info):
        nonlocal operation
        operation = func.__name__
        error = exc_info[1]
        if os.name == "nt" and operation == "unlink" and getattr(error, "winerror", None) == 5:
            operation = "lstat"
            info = os.lstat(path)
            operation = "unlink"
            # Changing attributes on a hard link would also change the published file.
            if (stat.S_ISREG(info.st_mode) and not is_reparse(info) and info.st_nlink == 1
                    and info.st_file_attributes & stat.FILE_ATTRIBUTE_READONLY):
                operation = "chmod"
                os.chmod(path, stat.S_IWRITE)
                operation = "unlink"
                func(path)
                return
        raise error

    # A process may briefly retain a handle to a staging file or directory.
    # Retry the traversal only for Windows sharing violations during removal.
    for delay in (0.02, 0.05, 0.1, 0.2, 0.4, None):
        operation = "rmtree"
        try:
            shutil.rmtree(stage, onerror=onerror)
            return
        except OSError as error:
            winerror = getattr(error, "winerror", None)
            if (delay is not None and os.name == "nt" and winerror == 32
                    and operation in ("rmdir", "unlink")):
                time.sleep(delay)
                continue
            detail = f"{operation}, WinError {winerror}" if type(winerror) is int else operation
            raise ArtifactError(f"Protected temporary artifact cleanup failed ({detail}).") from None


@contextmanager
def protected_stage(workspace):
    # CPython 3.12.4+ maps mode 0700 to a protected Windows DACL. That DACL
    # can omit the workspace user's restricted-token SIDs and block Azure CLI
    # I/O. Inherit the already protected workspace DACL on Windows instead.
    mode = 0o700 if os.name == "posix" else 0o777
    stage = None
    for _ in range(tempfile.TMP_MAX):
        candidate = workspace / f"transfer-{uuid.uuid4().hex}"
        try:
            candidate.mkdir(mode=mode)
            stage = candidate
            break
        except FileExistsError:
            continue
        except OSError:
            raise ArtifactError("Could not create a protected temporary workspace.") from None
    if stage is None:
        raise ArtifactError("Could not allocate a protected temporary workspace.")

    try:
        yield stage
    finally:
        _remove_stage(stage)


def run_az(command, cwd):
    executable = shutil.which("az")
    if not executable:
        raise ArtifactError("Azure CLI is unavailable.")
    if os.name == "nt" and Path(executable).suffix.lower() in (".cmd", ".bat"):
        # Batch wrappers forward %* through cmd.exe. Keep user-controlled
        # workspace names out of the command line, including % and !.
        if cwd.drive.startswith("\\\\"):
            raise ArtifactError("Use a local drive for the workspace with a Windows batch Azure CLI.")
        file_index = command.index("--file") + 1
        try:
            relative = Path(command[file_index]).relative_to(cwd)
        except ValueError:
            raise ArtifactError("Invalid staged artifact path for the Azure CLI.") from None
        if not re.fullmatch(r"transfer-[0-9a-f]{32}/(?:artifact|verified)", relative.as_posix()):
            raise ArtifactError("Invalid staged artifact path for the Azure CLI.")
        command = [*command[:file_index], str(relative), *command[file_index + 1:]]
    # Explicit login auth and clean storage overrides prevent accidental key/SAS use.
    env = {key: value for key, value in os.environ.items()
           if not key.upper().startswith("AZURE_STORAGE_")}
    try:
        result = subprocess.run(
            [executable, *command], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=900, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise ArtifactError("Azure CLI could not complete the operation.") from None
    if result.returncode:
        raise ArtifactError("Azure Blob operation failed. Check login, RBAC, firewall and artifact existence.")


def transfer(operation, account, subscription, workspace, filename, kind,
             version=None, sha256=None, size=None, runner=run_az):
    if operation not in ("upload", "download"):
        raise ArtifactError("Unsupported operation.")
    if not re.fullmatch(r"[a-z0-9]{3,24}", account):
        raise ArtifactError("Invalid storage account name.")
    try:
        parsed_subscription = uuid.UUID(subscription)
        valid_subscription = str(parsed_subscription) == subscription.lower() and parsed_subscription.int != 0
    except ValueError:
        valid_subscription = False
    if not valid_subscription:
        raise ArtifactError("Provide the explicit subscription UUID.")
    container, blob, sha256, size = identity(kind, version, sha256, size)
    try:
        workspace = protected_workspace(workspace)
    except OSError:
        raise ArtifactError("Protected workspace I/O failed; check workspace access.") from None
    destination = local_artifact(workspace, filename, kind)
    if operation == "download" and os.path.lexists(destination):
        raise ArtifactError("Destination already exists.")
    if operation == "upload":
        try:
            verify(destination, sha256, size)
        except OSError:
            raise ArtifactError("Artifact verification I/O failed; check source file access.") from None

    # Use the stable workspace as cwd so CLI descendants cannot pin the stage by cwd.
    common = ["--account-name", account, "--subscription", subscription,
              "--container-name", container, "--name", blob, "--auth-mode", "login",
              "--only-show-errors", "--output", "none", "--no-progress"]
    with protected_stage(workspace) as stage:
        if operation == "upload":
            # Snapshot the verified bytes before handing them to the external CLI.
            snapshot = stage / "artifact"
            try:
                shutil.copyfile(destination, snapshot)
            except OSError:
                raise ArtifactError("Artifact transfer I/O failed while staging the upload.") from None
            try:
                verify(snapshot, sha256, size)
            except OSError:
                raise ArtifactError("Artifact verification I/O failed for the upload snapshot.") from None
            try:
                runner(["storage", "blob", "upload", *common, "--file", str(snapshot),
                        "--type", "block", "--overwrite", "false", "--if-none-match", "*"], workspace)
            except OSError:
                raise ArtifactError("Artifact transfer I/O failed during upload.") from None

        # Read back even after upload; an acknowledged write alone is insufficient evidence.
        downloaded = stage / "verified"
        try:
            runner(["storage", "blob", "download", *common, "--file", str(downloaded)], workspace)
        except OSError:
            raise ArtifactError("Artifact transfer I/O failed during readback.") from None
        try:
            verify(downloaded, sha256, size)
        except OSError:
            raise ArtifactError("Artifact verification I/O failed for the readback.") from None
        if operation == "download":
            if os.name == "posix":
                try:
                    downloaded.chmod(0o600)
                except OSError:
                    raise ArtifactError("Artifact publication failed while protecting destination permissions.") from None
            # Atomic publication fails if another process created the destination meanwhile.
            try:
                os.link(downloaded, destination)
            except OSError:
                raise ArtifactError("Artifact publication failed; check destination access and existence.") from None

    return f"{container}/{blob}", sha256, size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("upload", "download"))
    parser.add_argument("kind", choices=("backup", "model"))
    parser.add_argument("--account", required=True)
    parser.add_argument("--subscription", required=True)
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--file", required=True)
    parser.add_argument("--version")
    parser.add_argument("--sha256")
    parser.add_argument("--size", type=int)
    args = parser.parse_args()
    try:
        blob, sha256, size = transfer(args.operation, args.account, args.subscription,
                                       args.workspace, args.file, args.kind,
                                       args.version, args.sha256, args.size)
    except ArtifactError as error:
        print(str(error), file=sys.stderr)
        return 1
    except OSError:
        print("Protected artifact I/O failed; check file access, free space and destination existence.", file=sys.stderr)
        return 1
    print(f"Verified {args.operation} {blob} SHA-256={sha256} bytes={size}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
