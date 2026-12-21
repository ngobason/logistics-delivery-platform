import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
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
        path = cwd / args[args.index("--file") + 1]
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
        with self.assertRaises(FileExistsError):
            self.transfer("download", "restore.dump")
        self.assertEqual(self.service.race_destination.read_bytes(), b"existing")
        self.assertEqual(self.file.read_bytes(), self.data)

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


if __name__ == "__main__":
    unittest.main()
