"""Operator-mediated Blob transfers using an existing Azure CLI login."""

import argparse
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


def run_az(command, cwd):
    executable = shutil.which("az")
    if not executable:
        raise ArtifactError("Azure CLI is unavailable.")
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
    workspace = protected_workspace(workspace)
    destination = local_artifact(workspace, filename, kind)
    if operation == "download" and os.path.lexists(destination):
        raise ArtifactError("Destination already exists.")
    if operation == "upload":
        verify(destination, sha256, size)

    # Only fixed, validated arguments reach az (also safe for the Windows az.cmd launcher).
    common = ["--account-name", account, "--subscription", subscription,
              "--container-name", container, "--name", blob, "--auth-mode", "login",
              "--only-show-errors", "--output", "none", "--no-progress"]
    with tempfile.TemporaryDirectory(prefix="transfer-", dir=workspace) as temporary:
        stage = Path(temporary)
        if operation == "upload":
            # Snapshot the verified bytes before handing them to the external CLI.
            shutil.copyfile(destination, stage / "artifact")
            verify(stage / "artifact", sha256, size)
            runner(["storage", "blob", "upload", *common, "--file", "artifact",
                    "--type", "block", "--overwrite", "false", "--if-none-match", "*"], stage)

        # Read back even after upload; an acknowledged write alone is insufficient evidence.
        runner(["storage", "blob", "download", *common, "--file", "verified"], stage)
        downloaded = stage / "verified"
        verify(downloaded, sha256, size)
        if operation == "download":
            if os.name == "posix":
                downloaded.chmod(0o600)
            # Atomic publication fails if another process created the destination meanwhile.
            os.link(downloaded, destination)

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
