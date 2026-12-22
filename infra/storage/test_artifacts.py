import hashlib
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import artifacts


class FakeBlobService:
    def __init__(self):
        self.blobs = {}
        self.calls = []
        self.corrupt = False
        self.race_destination = None

    def __call__(self, args, cwd):
        self.calls.append(args)
        assert args[args.index("--auth-mode") + 1] == "login"
        key = (args[args.index("--container-name") + 1], args[args.index("--name") + 1])
        path = Path(args[args.index("--file") + 1])
        assert path.is_absolute() and path.parent.parent == cwd
        if args[2] == "upload":
            assert args[args.index("--type") + 1] == "block"
            assert args[args.index("--overwrite") + 1] == "false"
            assert args[args.index("--if-none-match") + 1] == "*"
            if key in self.blobs:
                raise artifacts.ArtifactError("Blob exists.")
            self.blobs[key] = path.read_bytes()
        else:
            path.write_bytes(b"x" * len(self.blobs[key]) if self.corrupt else self.blobs[key])
            if self.race_destination:
                self.race_destination.write_bytes(b"existing")


class TransferTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name).resolve()
        self.data = b"synthetic artifact"
        self.sha = hashlib.sha256(self.data).hexdigest()
        self.file = self.workspace / "source.dump"
        self.file.write_bytes(self.data)
        self.service = FakeBlobService()

    def transfer(self, operation="upload", filename="source.dump", **overrides):
        args = dict(operation=operation, account="exampleaccount", subscription="11111111-2222-3333-4444-555555555555",
                    workspace=self.workspace, filename=filename, kind="backup", version="20261221T120000Z",
                    sha256=self.sha, size=len(self.data), runner=self.service)
        args.update(overrides)
        return artifacts.transfer(**args)

    def test_backup_round_trip_and_remote_overwrite(self):
        name, digest, size = self.transfer()
        self.assertEqual(name, f"backups/postgres/20261221T120000Z/{self.sha}-{len(self.data)}.dump")
        self.assertEqual((digest, size), (self.sha, len(self.data)))
        self.assertEqual(len(self.service.calls), 2)
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer()
        self.transfer("download", "restore.dump")
        self.assertEqual((self.workspace / "restore.dump").read_bytes(), self.data)
        self.assertEqual(set(p.name for p in self.workspace.iterdir()), {"source.dump", "restore.dump"})

    def test_model_round_trip_uses_reviewed_identity(self):
        model = {**artifacts.MODEL, "ARTIFACT_SHA256": self.sha, "ARTIFACT_SIZE_BYTES": len(self.data)}
        (self.workspace / "source.joblib").write_bytes(self.data)
        with patch.object(artifacts, "MODEL", model):
            options = dict(kind="model", version=None, sha256=None, size=None)
            name, _, _ = self.transfer(filename="source.joblib", **options)
            self.assertEqual(name, f"models/v2-mae/hgb-b-mae/{self.sha}-{len(self.data)}.joblib")
            self.transfer("download", "restore.joblib", **options)
            self.assertEqual((self.workspace / "restore.joblib").read_bytes(), self.data)
            self.assertFalse(list(self.workspace.glob("transfer-*")))
            with self.assertRaises(artifacts.ArtifactError):
                self.transfer(filename="source.joblib", **{**options, "sha256": self.sha})

    def test_invalid_hash_size_and_paths_fail_before_cli(self):
        for options in ({"sha256": "bad"}, {"sha256": "0" * 64}, {"size": 0}, {"size": 999},
                        {"version": "../../models"}, {"version": "20260230T120000Z"},
                        {"filename": "../source.dump"}, {"filename": "other/source.dump"},
                        {"filename": "source.dump:stream"}, {"filename": "NUL.dump"},
                        {"filename": "source.joblib"}, {"account": "https://example"},
                        {"subscription": "--debug"}, {"kind": "models"},
                        {"workspace": artifacts.ROOT}, {"workspace": Path("relative")}):
            with self.subTest(options=options), self.assertRaises(artifacts.ArtifactError):
                self.transfer(**options)
        self.assertEqual(self.service.calls, [])

    def test_real_frozen_model_rejects_unapproved_bytes(self):
        (self.workspace / "source.joblib").write_bytes(self.data)
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer(filename="source.joblib", kind="model", version=None, sha256=None, size=None)
        self.assertEqual(self.service.calls, [])

    def test_corrupt_download_and_upload_readback_fail(self):
        self.service.corrupt = True
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer()
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer("download", "restore.dump")
        self.assertEqual(list(self.workspace.iterdir()), [self.file])

    def test_existing_destination_and_publication_race(self):
        self.transfer()
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer("download")
        self.service.race_destination = self.workspace / "restore.dump"
        with self.assertRaisesRegex(artifacts.ArtifactError, "Artifact publication failed"):
            self.transfer("download", "restore.dump")
        self.assertEqual(self.service.race_destination.read_bytes(), b"existing")
        self.assertEqual(self.file.read_bytes(), self.data)

    @unittest.skipUnless(os.name == "nt" and
                         (sys.version_info >= (3, 13) or
                          (sys.version_info[:2] == (3, 12) and sys.version_info.micro >= 4)),
                         "CPython 3.12.4+ Windows temporary-directory ACL regression")
    def test_windows_stage_inherits_workspace_acl_and_is_removed(self):
        with artifacts.protected_stage(self.workspace) as stage:
            result = subprocess.run(["icacls", str(stage)], capture_output=True, text=True, check=True)
            self.assertIn("(I)", result.stdout)
            self.assertTrue(stage.is_dir())
        self.assertFalse(stage.exists())

    def test_cleanup_failure_is_sanitized_and_controlled(self):
        stage = None
        with patch.object(artifacts.shutil, "rmtree", side_effect=PermissionError(
                5, "Access is denied", "synthetic-sensitive-path")):
            with self.assertRaisesRegex(artifacts.ArtifactError, "temporary artifact cleanup failed") as raised:
                with artifacts.protected_stage(self.workspace) as stage:
                    pass
        self.assertNotIn("synthetic-sensitive-path", str(raised.exception))
        self.assertTrue(stage.exists())
        stage.rmdir()

    @unittest.skipUnless(os.name == "nt", "Windows sharing violations")
    def test_persistent_rmdir_sharing_violation_keeps_published_file(self):
        self.transfer()
        error = OSError(13, "synthetic diagnostic", "synthetic-sensitive-path", 32)

        def blocked(path, *, onerror):
            # Model the last step of rmtree after it has unlinked the staged file.
            (path / "verified").unlink(missing_ok=True)
            onerror(os.rmdir, str(path), (type(error), error, None))

        with patch.object(artifacts.shutil, "rmtree", side_effect=blocked) as remove, \
                patch.object(artifacts.time, "sleep") as sleep:
            with self.assertRaisesRegex(artifacts.ArtifactError, r"cleanup failed \(rmdir, WinError 32\)") as raised:
                self.transfer("download", "restore.dump")
        self.assertNotIn("synthetic", str(raised.exception))
        self.assertEqual(remove.call_count, 6)
        self.assertEqual(sleep.call_count, 5)
        self.assertEqual((self.workspace / "restore.dump").read_bytes(), self.data)
        stage, = self.workspace.glob("transfer-*")
        stage.rmdir()

    def synthetic_cli(self):
        root = self.workspace
        script = root / "launcher.py"
        if os.name == "nt":
            launcher = root / "synthetic cli.cmd"
            launcher.write_text(f'@"{sys.executable}" "%~dp0launcher.py" %*\n')
        else:
            launcher = root / "synthetic cli"
            launcher.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(script))} \"$@\"\n")
            launcher.chmod(0o700)
        script.write_text(
            "from pathlib import Path\n"
            "import os, subprocess, sys, time\n"
            "root = Path(__file__).parent\n"
            "args = sys.argv[1:]\n"
            "file = Path(args[args.index('--file') + 1])\n"
            "assert args[:2] == ['storage', 'blob']\n"
            "if file != Path('verified'):\n"
            "    assert file.is_absolute() == (os.name != 'nt')\n"
            "    assert file.resolve().parent.parent == Path.cwd()\n"
            "blob = root / 'synthetic-blob'\n"
            "if args[2] == 'upload':\n"
            "    assert args[args.index('--overwrite') + 1] == 'false'\n"
            "    assert args[args.index('--if-none-match') + 1] == '*'\n"
            "    with blob.open('xb') as output:\n"
            "        output.write(file.read_bytes())\n"
            "else:\n"
            "    assert args[2] == 'download'\n"
            "    file.write_bytes(blob.read_bytes())\n"
            "if os.name == 'nt':\n"
            "    from uuid import uuid4\n"
            "    marker = root / uuid4().hex\n"
            "    subprocess.Popen([sys.executable, str(root / 'holder.py'), str(marker)], close_fds=True)\n"
            "    for _ in range(500):\n"
            "        if marker.with_suffix('.ready').exists():\n"
            "            break\n"
            "        time.sleep(.01)\n"
            "    else:\n"
            "        sys.exit(2)\n"
        )
        (root / "holder.py").write_text(
            "from pathlib import Path\n"
            "import os, sys, tempfile, time\n"
            "marker = Path(sys.argv[1])\n"
            "marker.with_suffix('.ready').touch()\n"
            "for _ in range(1000):\n"
            "    if (marker.parent / 'release').exists():\n"
            "        break\n"
            "    time.sleep(.01)\n"
            "os.chdir(tempfile.gettempdir())\n"
            "marker.with_suffix('.done').touch()\n"
        )

        def release_holders():
            (root / "release").touch()
            for _ in range(500):
                if all(marker.with_suffix(".done").exists() for marker in root.glob("*.ready")):
                    return
                time.sleep(.01)
            self.fail("Synthetic cwd holder did not release its directory")

        self.addCleanup(release_holders)
        return launcher, release_holders

    @unittest.skipUnless(os.name == "nt", "Windows batch launcher and cwd handles")
    def test_old_batch_stage_cwd_exhausts_cleanup_retries(self):
        launcher, release = self.synthetic_cli()
        (self.workspace / "synthetic-blob").write_bytes(self.data)
        destination = self.workspace / "baseline.joblib"
        try:
            with self.assertRaisesRegex(artifacts.ArtifactError, r"cleanup failed \(rmdir, WinError 32\)"):
                with artifacts.protected_stage(self.workspace) as stage:
                    subprocess.run([str(launcher), "storage", "blob", "download", "--file", "verified"],
                                   cwd=stage, check=True, timeout=10, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    os.link(stage / "verified", destination)
            self.assertFalse(list(self.workspace.glob("*.done")))
            self.assertEqual(list(stage.iterdir()), [])
            self.assertEqual(destination.read_bytes(), self.data)
        finally:
            release()
        stage.rmdir()

    def test_real_cli_upload_readback_and_download_with_workspace_cwd(self):
        launcher, _ = self.synthetic_cli()
        workspace = self.workspace / "workspace caf\u00e9 \u96ea & %TEMP% !"
        workspace.mkdir(mode=0o700 if os.name == "posix" else 0o777)
        source = workspace / "source.dump"
        source.write_bytes(self.data)
        model = {**artifacts.MODEL, "ARTIFACT_SHA256": self.sha, "ARTIFACT_SIZE_BYTES": len(self.data)}
        with patch.object(artifacts.shutil, "which", return_value=str(launcher)), \
                patch.object(artifacts, "MODEL", model), \
                patch.object(artifacts, "time", wraps=time) as clock:
            self.transfer(workspace=workspace, runner=artifacts.run_az)
            self.assertEqual(list(workspace.iterdir()), [source])
            self.transfer("download", "restore.joblib", workspace=workspace, kind="model",
                          version=None, sha256=None, size=None, runner=artifacts.run_az)
            clock.sleep.assert_not_called()
        self.assertEqual({p.name for p in workspace.iterdir()}, {"source.dump", "restore.joblib"})
        self.assertEqual((workspace / "restore.joblib").read_bytes(), self.data)
        self.assertEqual(source.read_bytes(), self.data)
        if os.name == "nt":
            self.assertEqual(len(list(self.workspace.glob("*.ready"))), 3)
            self.assertFalse(list(self.workspace.glob("*.done")))

    @unittest.skipUnless(os.name == "nt", "Windows batch argument validation")
    def test_batch_rejects_non_generated_file_arguments(self):
        for path in (self.workspace / "transfer-%TEMP%" / "verified",
                     self.workspace / ("transfer-" + "a" * 32) / "verified&echo",
                     self.workspace.parent / ("transfer-" + "a" * 32) / "verified"):
            with self.subTest(path=path.name), \
                    patch.object(artifacts.shutil, "which", return_value="az.cmd"), \
                    patch.object(artifacts.subprocess, "run") as run:
                with self.assertRaisesRegex(artifacts.ArtifactError, "^Invalid staged artifact path"):
                    artifacts.run_az(["storage", "blob", "download", "--file", str(path)], self.workspace)
                run.assert_not_called()

    def test_cli_transfer_oserror_has_sanitized_phase(self):
        def denied(args, cwd):
            raise PermissionError(5, "Access is denied", str(cwd / "sensitive"))

        with self.assertRaisesRegex(artifacts.ArtifactError, "Artifact transfer I/O failed during upload") as raised:
            self.transfer(runner=denied)
        self.assertNotIn("sensitive", str(raised.exception))
        self.assertEqual({path.name for path in self.workspace.iterdir()}, {"source.dump"})

    @unittest.skipUnless(os.name == "posix", "POSIX ownership and mode check")
    def test_unprotected_workspace_and_symlink(self):
        self.workspace.chmod(0o755)
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer()
        self.workspace.chmod(0o700)
        (self.workspace / "alias.dump").symlink_to(self.file)
        with self.assertRaises(artifacts.ArtifactError):
            self.transfer(filename="alias.dump")
        self.assertEqual(self.service.calls, [])

    def test_cli_discards_diagnostics_and_credential_overrides(self):
        with patch.dict(os.environ, {"AZURE_STORAGE_KEY": "synthetic", "AZURE_STORAGE_SAS_TOKEN": "synthetic"}), \
                patch.object(artifacts.shutil, "which", return_value="az"), \
                patch.object(artifacts.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)) as run:
            with self.assertRaisesRegex(artifacts.ArtifactError, "Azure Blob operation failed"):
                artifacts.run_az(["storage", "blob", "download"], self.workspace)
            kwargs = run.call_args.kwargs
            self.assertNotIn("AZURE_STORAGE_KEY", kwargs["env"])
            self.assertNotIn("AZURE_STORAGE_SAS_TOKEN", kwargs["env"])
            self.assertEqual(kwargs["stdout"], subprocess.DEVNULL)
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)

    def test_cli_runner_waits_for_synthetic_process_and_releases_file(self):
        code = "from pathlib import Path; Path('verified').write_bytes(b'synthetic readback')"
        with patch.object(artifacts.shutil, "which", return_value=sys.executable):
            artifacts.run_az(["-c", code], self.workspace)
        verified = self.workspace / "verified"
        self.assertEqual(verified.read_bytes(), b"synthetic readback")
        verified.unlink()


if __name__ == "__main__":
    unittest.main()
