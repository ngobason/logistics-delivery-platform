"""Synthetic manifest, image isolation and deployment recovery tests."""

import copy
import io
import runpy
import shutil
import subprocess
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from deploy import (
    CONTROLLER_DIR, INFRA, RELEASE_FILES, Deployment, compose_files,
    deployment_lock, fingerprint, runtime_operation, save_state, check_maps_environment, MAPS_IMAGE_LABEL,
)
from runtime import compare_projects, verify_container, verify_endpoints, verify_networks, verify_volumes
from manifest import MODEL, REPOS, SOURCE, InvalidRelease, generate, read_json, validate

A, B, C = (str(i) * 40 for i in range(1, 4))
DIGESTS = ["sha256:" + str(i) * 64 for i in range(4, 7)]
REFS = generate(B, DIGESTS)["images"]
RULE_REFS = {key: value for key, value in REFS.items() if key != "ai-eta"}
IDS = dict(zip(RULE_REFS, DIGESTS))
INFRA_IDS = ("postgres-id", "redis-id", "rabbitmq-id")

def manifest_sha(revision):
    digests = DIGESTS if revision == B else [f"sha256:{digit * 64}" for digit in "789"]
    return fingerprint(json.dumps(generate(revision, digests)).encode("utf-8"))


class ManifestTests(unittest.TestCase):
    def test_round_trip(self):
        self.assertEqual(validate(generate(B, DIGESTS), B)["images"], REFS)

    def test_invalid_revision_references_and_identity(self):
        for field, value in (
            ("schema", True), ("extra", 1), ("source_revision", A),
            ("model", dict(MODEL, sha256="0" * 64)), ("model", dict(MODEL, size_bytes=float(MODEL["size_bytes"]))),
            ("images", dict(REFS, core=f"{REPOS['core']}:{B}")),
            ("images", dict(REFS, core=f"{REPOS['frontend']}@{DIGESTS[0]}")),
            ("images", dict(REFS, core=f"{REPOS['core']}@sha256:123")),
            ("images", RULE_REFS), ("images", dict(REFS, unexpected="value")),
        ):
            with self.subTest(field=field, value=value), self.assertRaises(InvalidRelease):
                value_to_validate = generate(B, DIGESTS)
                value_to_validate[field] = value
                validate(value_to_validate, B)

    def test_duplicate_json_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "manifest.json"
            path.write_text('{"images":{"core":1,"core":2}}', encoding="utf-8")
            with self.assertRaisesRegex(InvalidRelease, "Invalid JSON"):
                read_json(path)

    def test_release_directory_rejects_traversal_before_filesystem_access(self):
        deployment = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        with self.assertRaisesRegex(InvalidRelease, "full source commit SHA"):
            deployment.directory("../release")

    def test_model_checksum_even_when_file_size_matches(self):
        model = Path("/synthetic/frozen.joblib")
        deployment = Deployment(Path("/synthetic/store"), Path("/synthetic/runtime"), "shadow", None, 0)
        with patch("deploy.protected"), patch.object(Path, "stat") as stat, patch.object(Path, "open") as open_file:
            stat.return_value.st_size = MODEL["size_bytes"]
            open_file.return_value = io.BytesIO(b"x" * MODEL["size_bytes"])
            with self.assertRaisesRegex(InvalidRelease, "checksum"):
                deployment.check_model(model)


class InboxSchemaTests(unittest.TestCase):
    def test_schema_result_is_required_and_probe_is_read_only(self):
        deployment = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        for result in ("t", "f", "", None):
            with self.subTest(result=result), patch.object(deployment, "docker", return_value=result) as docker:
                if result == "t":
                    deployment.verify_inbox_schema(INFRA_IDS[0])
                else:
                    with self.assertRaisesRegex(InvalidRelease, "Verify migration 006"):
                        deployment.verify_inbox_schema(INFRA_IDS[0])
                args, options = docker.call_args
                self.assertEqual(args[:2], ("exec", INFRA_IDS[0]))
                self.assertIn("default_transaction_read_only=on", args[-3])
                self.assertIn("ON_ERROR_STOP=1", args[-3])
                self.assertIn("customer_notification_inbox LIMIT 0", args[-1])
                self.assertIn("idx_customer_notification_unread", args[-1])
                self.assertEqual(options["timeout"], 10)


class MapsPolicyTests(unittest.TestCase):
    def fixture(self):
        return {"core-api": {"environment": {
            "MAPS_PROVIDER": "azure", "AZURE_MAPS_SUBSCRIPTION_KEY": "maps-fixture-only",
            "AZURE_MAPS_TILE_MONTHLY_LIMIT": "60000", "AZURE_MAPS_ROUTE_MONTHLY_LIMIT": "800",
            "AZURE_MAPS_TILE_PER_MINUTE": "120",
        }}, "frontend": {"environment": {}}, "gps-worker": {"environment": {}}}

    def test_maps_runtime_and_historical_configurations(self):
        check_maps_environment(self.fixture())
        check_maps_environment({"core-api": {"environment": {}}, "frontend": {"environment": {}}})
        disabled = self.fixture()
        disabled["core-api"]["environment"].update(MAPS_PROVIDER="disabled", AZURE_MAPS_SUBSCRIPTION_KEY="")
        check_maps_environment(disabled)
        for change in (
            lambda c: c["core-api"]["environment"].update(MAPS_PROVIDER="nominatim"),
            lambda c: c["core-api"]["environment"].update(AZURE_MAPS_SUBSCRIPTION_KEY=""),
            lambda c: c["core-api"]["environment"].pop("AZURE_MAPS_ROUTE_MONTHLY_LIMIT"),
            lambda c: c["core-api"]["environment"].update(AZURE_MAPS_TILE_MONTHLY_LIMIT="-1"),
            lambda c: c["core-api"]["environment"].update(AZURE_MAPS_ENDPOINT="https://example.invalid"),
            lambda c: c["frontend"]["environment"].update(AZURE_MAPS_SUBSCRIPTION_KEY="fixture"),
            lambda c: c["gps-worker"]["environment"].update(MAPS_PROVIDER="azure"),
            lambda c: c["frontend"]["environment"].update(VITE_EXTERNAL_PROVIDERS="azure"),
        ):
            config = self.fixture()
            change(config)
            with self.assertRaises(InvalidRelease):
                check_maps_environment(config)

    def test_maps_runtime_change_requires_new_baseline(self):
        baseline = {"services": self.fixture()}
        target = copy.deepcopy(baseline)
        target["services"]["core-api"]["environment"]["AZURE_MAPS_SUBSCRIPTION_KEY"] = "new-fixture"
        with self.assertRaisesRegex(InvalidRelease, "runtime configuration"):
            compare_projects(baseline, target, {"core-api": "core", "frontend": "frontend"})
        legacy = copy.deepcopy(baseline)
        legacy["services"]["core-api"]["environment"] = {}
        with self.assertRaisesRegex(InvalidRelease, "runtime configuration"):
            compare_projects(legacy, baseline, {"core-api": "core", "frontend": "frontend"})

    def test_frontend_provider_label_is_bound_to_approved_source(self):
        deployment = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        slot = {"legacy": None, "revision": B}
        refs = {"frontend": RULE_REFS["frontend"]}
        for mode in ("disabled", "azure"):
            labels = {"org.opencontainers.image.revision": B, "org.opencontainers.image.source": SOURCE,
                      MAPS_IMAGE_LABEL: mode}
            source = {"compose.cloud.yaml": f"        VITE_EXTERNAL_PROVIDERS: {mode}\n".encode()}
            def docker(*_args, **_kwargs):
                return f'{json.dumps(DIGESTS[1])} linux amd64 {json.dumps(labels)}'
            with patch.object(deployment, "checked_sources", return_value=source), patch.object(deployment, "docker", side_effect=docker):
                self.assertEqual(deployment.image_ids(slot, refs), {"frontend": DIGESTS[1]})
                labels[MAPS_IMAGE_LABEL] = "enabled"
                with self.assertRaisesRegex(InvalidRelease, "provider metadata"):
                    deployment.image_ids(slot, refs)


class MockDeployment(Deployment):
    def __init__(self, store, mode="rule", https_host=None):
        super().__init__(store, store / "runtime.env", mode, https_host, 0)
        if not self.runtime.exists():
            self.runtime.write_text("JWT_SECRET=fixture_only\n", encoding="utf-8")
        self.operations = []
        self.pull_failure = None
        self.verify_failures = {}
        self.fixture = {"services": dict.fromkeys((*self.apps, *INFRA), {})}
        self.converging = False

    def directory(self, revision):
        return self.store / revision

    def baseline(self, revision):
        ids = IDS | ({"ai-eta": DIGESTS[-1]} if self.mode == "shadow" else {})
        return self.approve_slot(revision, ids)

    def source_inputs(self, release):
        names = compose_files(self.mode, self.https) + (RELEASE_FILES if self.mode == "shadow" else RELEASE_FILES[:1])
        return dict.fromkeys(names, b"synthetic compose input")

    def compare_image_runtime(self, config, old_ids, new_ids):
        pass

    def compose(self, release, images):
        self.checked_sources(release)

        def call(*command, **_kwargs):
            self.operations.append((release["revision"], command))
            if command[0] == "up":
                self.converging = True

        return call, self.fixture

    def docker(self, *args, **_kwargs):
        self.operations.append(("docker", args))
        if args[0] == "pull" and args[-1] == self.pull_failure:
            raise InvalidRelease("Synthetic pull failed.")

    def image_ids(self, release, refs):
        return IDS

    def inspect_running(self, ids, config, *, infrastructure_only=False, require_application_ready=True):
        return INFRA_IDS

    def verify_inbox_schema(self, postgres):
        pass

    def verify(self, call, config, ids):
        if self.converging:
            revision = self.operations[-1][0]
            if revision in self.verify_failures:
                raise self.verify_failures[revision]
        return INFRA_IDS


class ResourceDeployment(MockDeployment):
    """Exercise the real runtime check and convergence with offline Engine fixtures."""

    inspect_running = Deployment.inspect_running
    verify = Deployment.verify

    def __init__(self, store, mode="rule"):
        super().__init__(store, mode)
        spec, self.image, self.container = RunningConfigurationTests.fixture()
        spec = spec | {"networks": {"test": None}}
        self.fixture = {
            "name": "fixture",
            "networks": {"test": {"name": "fixture_test"}},
            "volumes": {},
            "services": {name: copy.deepcopy(spec) for name in (*self.apps, *INFRA)},
        }
        self.running_revision = A
        self.resource_settings = {}

    def compose(self, release, images):
        call, config = super().compose(release, images)

        def inspect_after_recreation(*command, **kwargs):
            call(*command, **kwargs)
            if command[0] == "up":
                self.running_revision = release["revision"]

        return inspect_after_recreation, config

    def docker(self, *args, **kwargs):
        if args[:2] == ("network", "inspect"):
            return json.dumps([{
                "Name": "fixture_test", "Id": "test-network", "Driver": "bridge", "Scope": "local",
                "Internal": False, "Attachable": False,
                "Labels": {"com.docker.compose.project": "fixture", "com.docker.compose.network": "test"},
            }])
        if args[:2] == ("volume", "inspect"):
            return "[]"
        return super().docker(*args, **kwargs)

    def containers(self, *, infrastructure_only=False):
        containers = {}
        settings = self.resource_settings.get(self.running_revision, {})
        for name in INFRA if infrastructure_only else self.fixture["services"]:
            container = copy.deepcopy(self.container)
            container["Name"] = f"/fixture-{name}-1"
            container["Image"] = IDS.get(self.apps.get(name), DIGESTS[-1])
            container["State"] = {"Running": True, "Restarting": False}
            endpoint = container["NetworkSettings"]["Networks"]["fixture_test"]
            endpoint.update(Aliases=[container["Name"].lstrip("/"), name], GwPriority=0)
            container["HostConfig"].update(settings.get(name, {}))
            containers[name] = container
        return containers

    def image_config(self, image_id):
        return self.image

    def image_ids(self, release, refs):
        return {name: IDS.get(name, DIGESTS[-1]) for name in refs}

    def probe(self, *args):
        pass

    def verify_mounted_model(self, container):
        pass


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Path(directory.name)
        self.deployment = MockDeployment(self.store)
        for revision in (A, B, C):
            path = self.deployment.store / revision
            path.mkdir()
            payload = generate(revision, DIGESTS if revision == B else [f"sha256:{digit * 64}" for digit in "789"])
            (path / "release-manifest.json").write_text(json.dumps(payload), encoding="utf-8")
        protection = patch("deploy.protected", side_effect=lambda path, **kwargs: path)
        protection.start()
        self.addCleanup(protection.stop)

    def slot(self, revision, legacy=None):
        accepted = self.deployment.approve_slot(revision, legacy)
        self.deployment.bind_effective(accepted, self.deployment.fixture)
        return accepted

    def write_state(self, current, previous=None, pending=None, *, older=()):
        inventory = {slot["revision"]: slot for slot in (current, previous, pending, *older)
                     if slot and slot["legacy"] is None}
        save_state(self.deployment.state_path, {
            "schema": 1, "mode": self.deployment.mode, "https_host": self.deployment.https,
            "runtime": fingerprint(self.deployment.runtime.read_bytes()),
            "current": current, "previous": previous, "pending": pending, "accepted": inventory,
        })

    def ups(self):
        return [(revision, command) for revision, command in self.deployment.operations if command[0] == "up"]

    def test_invalid_manifest_stops_before_pulling(self):
        self.write_state(self.slot(A))
        manifest = self.deployment.store / B / "release-manifest.json"
        manifest.write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(InvalidRelease, "manifest fields"):
            self.deployment.apply(B, None, manifest_sha256=manifest_sha(B))
        self.assertEqual(self.deployment.operations, [])

    def test_new_revision_replaced_between_preflight_and_apply(self):
        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B), preflight=True)
        (self.store / B / "release-manifest.json").write_text(json.dumps(generate(B, [f"sha256:{x * 64}" for x in "789"])),
                                                             encoding="utf-8")
        with self.assertRaisesRegex(InvalidRelease, "differs from the approved SHA-256"):
            self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.assertEqual(self.deployment.operations, [])

    def test_preflight_does_not_write_state_or_stage_images(self):
        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B), preflight=True)
        self.assertFalse(self.deployment.state_path.exists())
        self.assertEqual(self.deployment.operations, [])

    def test_migration_005_blocks_preflight_and_apply_before_any_mutation(self):
        self.write_state(self.slot(A))
        previous_state = self.deployment.state_path.read_bytes()
        for preflight in (True, False):
            with self.subTest(preflight=preflight), patch.object(self.deployment, "verify_inbox_schema",
                    side_effect=InvalidRelease("Verify migration 006")) as schema:
                with self.assertRaisesRegex(InvalidRelease, "Verify migration 006"):
                    self.deployment.apply(B, None, manifest_sha256=manifest_sha(B), preflight=preflight)
                schema.assert_called_once_with(INFRA_IDS[0])
                self.assertEqual(self.deployment.operations, [])
                self.assertEqual(self.deployment.state_path.read_bytes(), previous_state)

    def test_schema_recheck_after_pull_blocks_journal_and_recreation(self):
        self.write_state(self.slot(A))
        previous_state = self.deployment.state_path.read_bytes()
        with patch.object(self.deployment, "verify_inbox_schema",
                          side_effect=[None, InvalidRelease("Verify migration 006")]) as schema:
            with self.assertRaisesRegex(InvalidRelease, "Verify migration 006"):
                self.deployment.apply(B, None, manifest_sha256=manifest_sha(B))
        self.assertEqual([call.args for call in schema.call_args_list], [(INFRA_IDS[0],)] * 2)
        self.assertTrue(any(args[0] == "pull" for _, args in self.deployment.operations))
        self.assertEqual(self.ups(), [])
        self.assertEqual(self.deployment.state_path.read_bytes(), previous_state)

    def test_migration_006_allows_cutover_and_rollback_on_same_database(self):
        with patch.object(self.deployment, "verify_inbox_schema") as schema:
            self.deployment.apply(B, A, manifest_sha256=manifest_sha(B), preflight=True)
            self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
            self.deployment.rollback()
            self.deployment.verify_current()
        self.assertEqual([call.args for call in schema.call_args_list], [(INFRA_IDS[0],)] * 5)
        self.assertEqual([revision for revision, _ in self.ups()], [B, B, A, A])
        self.assertTrue(all(not set(INFRA) & set(command) for _, command in self.ups()))
        self.assertEqual(self.deployment.load_state()["current"], self.slot(A, IDS))

    def test_missing_schema_keeps_pending_rollback_record(self):
        self.write_state(self.slot(A), pending=self.slot(B))
        previous_state = self.deployment.state_path.read_bytes()
        with patch.object(self.deployment, "verify_inbox_schema", side_effect=InvalidRelease("Verify migration 006")):
            with self.assertRaisesRegex(InvalidRelease, "Verify migration 006"):
                self.deployment.rollback()
        self.assertEqual(self.deployment.operations, [])
        self.assertEqual(self.deployment.state_path.read_bytes(), previous_state)

    def test_failed_pull_leaves_services_and_state_untouched(self):
        self.write_state(self.slot(A))
        self.deployment.pull_failure = REFS["frontend"]
        with self.assertRaisesRegex(InvalidRelease, "Synthetic pull failed"):
            self.deployment.apply(B, None, manifest_sha256=manifest_sha(B))
        self.assertEqual(self.ups(), [])
        self.assertIsNone(self.deployment.load_state()["pending"])
        self.assertEqual(self.deployment.load_state()["current"], self.slot(A))

    def test_first_apply_retains_baseline_and_scopes_mutation(self):
        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        pulls = [args[-1] for origin, args in self.deployment.operations if args[0] == "pull"]
        self.assertEqual(pulls, list(RULE_REFS.values()))
        backend, frontend = self.ups()
        for revision, command in (backend, frontend):
            self.assertEqual(revision, B)
            self.assertIn("--no-deps", command)
            self.assertIn("--no-build", command)
            self.assertIn(" --pull never ", f" {' '.join(command)} ")
            self.assertFalse(set(INFRA) & set(command))
        self.assertEqual(backend[1][-4:], ("core-api", "gps-worker", "outbox-publisher", "notification-runner"))
        self.assertEqual(frontend[1][-2:], ("--force-recreate", "frontend"))
        self.assertEqual(self.deployment.load_state()["previous"], self.slot(A, IDS))
        self.deployment.operations.clear()
        self.deployment.rollback()
        self.assertEqual([revision for revision, _ in self.ups()], [A, A])
        self.assertFalse(any(args[0] == "pull" for _, args in self.deployment.operations))
        self.assertEqual(self.deployment.load_state()["current"], self.slot(A, IDS))

    def test_failed_readiness_restores_previous(self):
        self.write_state(self.slot(A), self.slot(C))
        self.deployment.verify_failures[B] = InvalidRelease("Synthetic readiness failure.")
        with self.assertRaisesRegex(InvalidRelease, "Previous runtime restored"):
            self.deployment.apply(B, None, manifest_sha256=manifest_sha(B))
        self.assertEqual([revision for revision, _ in self.ups()], [B, B, A, A])
        self.assertEqual(self.deployment.load_state()["current"], self.slot(A))
        self.assertEqual(self.deployment.load_state()["previous"], self.slot(C))
        self.assertIsNone(self.deployment.load_state()["pending"])

    def test_failed_automatic_rollback_keeps_recovery_record(self):
        self.write_state(self.slot(A))
        self.deployment.verify_failures.update({B: InvalidRelease("bad"), A: InvalidRelease("bad")})
        with self.assertRaisesRegex(InvalidRelease, "Pending recovery retained"):
            self.deployment.apply(B, None, manifest_sha256=manifest_sha(B))
        self.assertEqual(self.deployment.load_state()["pending"], self.slot(B))

    def test_interrupt_blocks_new_apply_until_explicit_rollback(self):
        self.write_state(self.slot(A), self.slot(C))
        self.deployment.verify_failures[B] = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            self.deployment.apply(B, None, manifest_sha256=manifest_sha(B))
        self.assertEqual(self.deployment.load_state()["pending"], self.slot(B))
        with self.assertRaisesRegex(InvalidRelease, "Interrupted release"):
            self.deployment.apply(C, None, manifest_sha256=manifest_sha(C))
        self.deployment.rollback()
        self.assertEqual([revision for revision, _ in self.ups()], [B, B, A, A])
        self.assertIsNone(self.deployment.load_state()["pending"])
        self.assertEqual(self.deployment.load_state()["previous"], self.slot(C))

    def test_replaced_manifest_rejected_by_verify_and_rollback(self):
        previous = self.slot(A)
        self.write_state(self.slot(B), previous)
        manifest = self.store / A / "release-manifest.json"
        manifest.write_text(json.dumps(generate(A, DIGESTS)), encoding="utf-8")
        with self.assertRaisesRegex(InvalidRelease, "Accepted release manifest differs"):
            self.deployment.rollback()
        self.assertEqual(self.ups(), [])
        self.assertEqual(self.deployment.load_state()["previous"], previous)

        manifest = self.store / B / "release-manifest.json"
        data = manifest.read_text(encoding="utf-8")
        manifest.write_text(data + "\n", encoding="utf-8")
        with self.assertRaisesRegex(InvalidRelease, "Accepted release manifest differs"):
            self.deployment.verify_current()

    def test_applied_digests_and_identity_are_persisted(self):
        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        accepted = self.deployment.load_state()["current"]
        self.assertEqual(accepted["images"], REFS)
        data = (self.store / B / "release-manifest.json").read_bytes()
        self.assertEqual(accepted["manifest"], fingerprint(data))
        self.assertNotIn("fixture_only", self.deployment.state_path.read_text(encoding="utf-8"))

    def test_tampered_state_reference_is_rejected_even_with_original_manifest_hash(self):
        current = self.slot(B)
        current["images"] = generate(B, [f"sha256:{digit * 64}" for digit in "789"])["images"]
        self.write_state(current)
        with self.assertRaisesRegex(InvalidRelease, "Accepted release manifest differs"):
            self.deployment.verify_current()

    def test_tampered_state_pointer_is_rejected_against_accepted_inventory(self):
        self.write_state(self.slot(A))
        state = self.deployment.load_state()
        state["current"]["effective"] = "0" * 64
        save_state(self.deployment.state_path, state)
        with self.assertRaisesRegex(InvalidRelease, "differs from the accepted inventory"):
            self.deployment.verify_current()

    def test_rebuild_of_older_accepted_source_revision_is_rejected(self):
        self.write_state(self.slot(B), self.slot(C), older=(self.slot(A),))
        (self.store / A / "release-manifest.json").write_text(json.dumps(generate(A, DIGESTS)), encoding="utf-8")
        with self.assertRaisesRegex(InvalidRelease, "Accepted release manifest differs"):
            self.deployment.apply(A, None, manifest_sha256=manifest_sha(A))
        self.assertEqual(self.deployment.operations, [])

    def test_effective_rollback_configuration_is_bound_even_with_same_source_inputs(self):
        self.write_state(self.slot(A), pending=self.slot(B))
        self.deployment.fixture = self.deployment.fixture | {"networks": {"replacement": {}}}
        with self.assertRaisesRegex(InvalidRelease, "Accepted effective Compose configuration differs"):
            self.deployment.rollback()
        self.assertEqual(self.ups(), [])

    def test_interrupted_recovery_rejects_replaced_runtime_then_uses_recorded_input(self):
        current, pending = self.slot(A), self.slot(B)
        self.write_state(current, pending=pending)
        original = self.deployment.runtime.read_bytes()
        self.deployment.runtime.write_bytes(b"JWT_SECRET=substituted")
        with self.assertRaisesRegex(InvalidRelease, "Protected runtime inputs differ"):
            self.deployment.rollback()
        self.assertEqual(self.ups(), [])
        self.assertEqual(self.deployment.load_state()["pending"], pending)
        self.deployment.runtime.write_bytes(original)
        self.deployment.rollback()
        self.assertEqual(self.deployment.load_state()["current"], current)
        self.assertIsNone(self.deployment.load_state()["pending"])

    def test_interrupted_recovery_rejects_replaced_current_manifest(self):
        self.write_state(self.slot(A), pending=self.slot(B))
        (self.store / A / "release-manifest.json").write_text(json.dumps(generate(A, DIGESTS)), encoding="utf-8")
        with self.assertRaisesRegex(InvalidRelease, "Accepted release manifest differs"):
            self.deployment.rollback()
        self.assertEqual(self.ups(), [])
        self.assertIsNotNone(self.deployment.load_state()["pending"])

    def test_interrupted_recovery_ignores_replaced_pending_manifest(self):
        self.write_state(self.slot(A), pending=self.slot(B))
        (self.store / B / "release-manifest.json").write_text(json.dumps(generate(B, [f"sha256:{x * 64}" for x in "789"])),
                                                             encoding="utf-8")
        self.deployment.rollback()
        self.assertEqual([revision for revision, _ in self.ups()], [A, A])
        self.assertEqual(self.deployment.load_state()["current"], self.slot(A))

    def test_changed_staged_compose_inputs_block_recovery(self):
        self.write_state(self.slot(A), pending=self.slot(B))
        original = self.deployment.source_inputs
        with patch.object(self.deployment, "source_inputs", side_effect=lambda release: original(release) |
                          {"compose.yaml": b"replacement"}):
            with self.assertRaisesRegex(InvalidRelease, "Accepted release Compose inputs differ"):
                self.deployment.rollback()
        self.assertEqual(self.ups(), [])

    def test_runtime_changes_during_pull_are_detected_before_update(self):
        original = self.deployment.docker

        def replace(*args, **kwargs):
            if args[0] == "pull":
                self.deployment.runtime.write_bytes(b"JWT_SECRET=changed")
            return original(*args, **kwargs)

        with patch.object(self.deployment, "docker", side_effect=replace):
            with self.assertRaisesRegex(InvalidRelease, "inputs changed during this operation"):
                self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.assertEqual(self.ups(), [])

    def test_unapproved_core_resources_block_preflight_and_apply_before_mutation(self):
        for field, limit in (("Memory", 536_870_912), ("NanoCpus", 500_000_000), ("PidsLimit", 128)):
            for preflight in (True, False):
                with self.subTest(field=field, preflight=preflight):
                    self.deployment = ResourceDeployment(self.store)
                    self.deployment.resource_settings[A] = {"core-api": {field: limit}}
                    with self.assertRaisesRegex(InvalidRelease, f"core-api differs in {field}"):
                        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B), preflight=preflight)
                    self.assertEqual(self.deployment.operations, [])
                    self.assertFalse(self.deployment.state_path.exists())

    def test_every_application_service_is_checked_before_pulling(self):
        self.deployment = ResourceDeployment(self.store, mode="shadow")
        for service in self.deployment.apps:
            with self.subTest(service=service):
                self.deployment.resource_settings[A] = {service: {"PidsLimit": 128}}
                with self.assertRaisesRegex(InvalidRelease, f"{service} differs in PidsLimit"):
                    self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
                self.assertEqual(self.deployment.operations, [])

    def test_drift_during_pull_is_caught_before_recreation(self):
        self.deployment = ResourceDeployment(self.store)
        docker = self.deployment.docker

        def change_during_pull(*args, **kwargs):
            if args[0] == "pull":
                self.deployment.resource_settings[A] = {"gps-worker": {"CpuShares": 512}}
            return docker(*args, **kwargs)

        with patch.object(self.deployment, "docker", side_effect=change_during_pull):
            with self.assertRaisesRegex(InvalidRelease, "gps-worker differs in CpuShares"):
                self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.assertTrue(any(command[0] == "pull" for _, command in self.deployment.operations))
        self.assertEqual(self.ups(), [])
        self.assertFalse(self.deployment.state_path.exists())

    def test_apply_convergence_rejects_resource_drift_and_restores_baseline(self):
        self.deployment = ResourceDeployment(self.store)
        self.deployment.resource_settings[B] = {"frontend": {"Memory": 536_870_912}}
        with self.assertRaisesRegex(InvalidRelease, r"frontend differs in Memory.*Previous runtime restored"):
            self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.assertEqual([revision for revision, _ in self.ups()], [B, B, A, A])
        state = self.deployment.load_state()
        self.assertEqual(state["current"]["revision"], A)
        self.assertIsNone(state["pending"])

    def test_rollback_checks_before_recreation_and_after_convergence(self):
        self.deployment = ResourceDeployment(self.store)
        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.deployment.operations.clear()
        self.deployment.resource_settings[B] = {"notification-runner": {"OomScoreAdj": 200}}
        with self.assertRaisesRegex(InvalidRelease, "notification-runner differs in OomScoreAdj"):
            self.deployment.rollback()
        self.assertEqual(self.ups(), [])
        self.assertIsNone(self.deployment.load_state()["pending"])

        self.deployment.resource_settings = {A: {"outbox-publisher": {"NanoCpus": 250_000_000}}}
        with self.assertRaisesRegex(InvalidRelease, "outbox-publisher differs in NanoCpus"):
            self.deployment.rollback()
        self.assertEqual([revision for revision, _ in self.ups()], [A, A])
        self.assertFalse(any(command[0] == "pull" for _, command in self.deployment.operations))
        state = self.deployment.load_state()
        self.assertEqual(state["current"]["revision"], B)
        self.assertEqual(state["pending"]["revision"], A)

    def test_apply_and_rollback_preserve_matching_nondefault_limits(self):
        self.deployment = ResourceDeployment(self.store)
        self.deployment.fixture["services"]["gps-worker"].update(
            cpus=0.5, mem_limit="536870912", pids_limit=64,
        )
        limits = {"NanoCpus": 500_000_000, "Memory": 536_870_912, "MemorySwap": 1_073_741_824, "PidsLimit": 64}
        self.deployment.resource_settings = {revision: {"gps-worker": limits} for revision in (A, B)}
        self.deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.deployment.rollback()
        self.assertEqual([revision for revision, _ in self.ups()], [B, B, A, A])
        self.assertEqual(self.deployment.load_state()["current"]["revision"], A)

    def test_recovery_can_inspect_infrastructure_with_missing_application_containers(self):
        controller = Deployment(self.deployment.store, self.deployment.runtime, "rule", None, 0)
        docker_output = json.dumps([
            {"Config": {"Labels": {"com.docker.compose.service": name}}} for name in INFRA
        ])
        with patch.object(controller, "docker", side_effect=["0123456789ab", docker_output]):
            self.assertEqual(set(controller.containers(infrastructure_only=True)), set(INFRA))

    @unittest.skipUnless(os.name == "posix", "requires the production POSIX flock implementation")
    def test_second_deployment_cannot_acquire_lock(self):
        lock = self.deployment.store / "release.lock"
        with deployment_lock(lock), self.assertRaisesRegex(InvalidRelease, "Another release operation"):
            with deployment_lock(lock):
                self.fail("concurrent lock acquisition")
        with deployment_lock(lock):
            pass



class RealComposeDeployment(MockDeployment):
    """Render real Compose with synthetic inputs. Keep every Engine action mocked."""

    source_inputs = Deployment.source_inputs
    compose = Deployment.compose

    def __init__(self, store, mode, https):
        super().__init__(store, mode, "example.invalid" if https else None)
        fixture = runpy.run_path(str(CONTROLLER_DIR / "infra/deploy/release-checks.py"))["FIXTURE"]
        fixture = fixture | {"JWT_SECRET": "synthetic-$literal"}
        self.runtime.write_text("".join(f"{key}='{value}'\n" for key, value in fixture.items()), encoding="utf-8")
        self.renders = []
        self.used_snapshots = []

    def docker(self, *args, env=None, **kwargs):
        if args[0] != "compose":
            return super().docker(*args, **kwargs)
        if "config" in args:
            inherited = {key: os.environ[key] for key in ("PATH", "SystemRoot", "USERPROFILE", "HOME", "DOCKER_CONFIG")
                         if key in os.environ}
            result = subprocess.run([shutil.which("docker") or "docker", *args], cwd=CONTROLLER_DIR,
                                    env=self.env | inherited | (env or {}),
                                    text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
            if result.returncode != 0:
                raise InvalidRelease("Real Compose render failed.")
            self.renders.append(json.loads(result.stdout))
            return result.stdout
        if "up" in args:
            files = [Path(args[i + 1]) for i, flag in enumerate(args[:-1]) if flag == "-f"]
            self.used_snapshots.append(json.loads(files[-1].read_text(encoding="utf-8")))
            revision = Path(args[args.index("--project-directory") + 1]).name
            self.operations.append((revision, args[args.index("up"):]))
            self.converging = True

    @runtime_operation
    def accept_fixture(self, revision):
        slot = self.approve_slot(revision)
        self.prepare(slot)
        return slot

class ComposeRolloutTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = Path(temp.name)
        protection = patch("deploy.protected", side_effect=lambda path, **kwargs: path)
        protection.start()
        self.addCleanup(protection.stop)
        for revision, digits in ((A, "789"), (B, "456")):
            directory = self.store / revision
            directory.mkdir()
            for name in compose_files("shadow", True) + RELEASE_FILES:
                shutil.copyfile(CONTROLLER_DIR / name, directory / name)
            data = generate(revision, [f"sha256:{digit * 64}" for digit in digits])
            (directory / "release-manifest.json").write_text(json.dumps(data), encoding="utf-8")

    def run_case(self, mode, https, cutover, preflight):
        deployment = RealComposeDeployment(self.store, mode, https)
        if cutover:
            deployment.state_path.unlink(missing_ok=True)
        else:
            with patch.object(deployment, "check_model"):
                current = deployment.accept_fixture(A)
            deployment.renders.clear()
            save_state(deployment.state_path, {
                "schema": 1, "mode": mode, "https_host": deployment.https, "runtime": fingerprint(deployment.runtime.read_bytes()),
                "current": current, "previous": None, "pending": None, "accepted": {A: current},
            })
        with patch.object(deployment, "check_model", return_value=None):
            deployment.apply(B, A if cutover else None, manifest_sha256=manifest_sha(B), preflight=preflight)
        new, frozen_new, old, frozen_old = deployment.renders
        self.assertNotEqual({key: value for key, value in new.items() if key != "services"},
                            {key: value for key, value in old.items() if key != "services"})
        self.assertNotEqual(new["x-core-release"]["image"], old["x-core-release"]["image"])
        self.assertNotEqual(frozen_new["services"]["core-api"]["image"], frozen_old["services"]["core-api"]["image"])
        self.assertEqual(frozen_new["services"]["core-api"]["environment"]["JWT_SECRET"], "synthetic-$$literal")
        self.assertNotIn("BROWSER_SESSION_ORIGIN", frozen_new["services"]["core-api"]["environment"])
        if https:
            self.assertEqual(frozen_new["services"]["core-api"]["entrypoint"], new["services"]["core-api"]["entrypoint"])
        if preflight:
            self.assertEqual(deployment.operations, [])
        else:
            accepted = deployment.load_state()
            self.assertEqual(accepted["current"]["images"], REFS)
            self.assertEqual(accepted["previous"]["legacy"] is not None, cutover)
            self.assertEqual(len(deployment.used_snapshots), 2)
        self.assertFalse(list(self.store.glob("operation-*")))
        return deployment

    def test_real_compose_rollout_matrix(self):
        for mode in ("rule", "shadow"):
            for https in (False, True):
                for cutover in (True, False):
                    for preflight in (True, False):
                        with self.subTest(mode=mode, https=https, cutover=cutover, preflight=preflight):
                            self.run_case(mode, https, cutover, preflight)

    def test_real_compose_configuration_drift_still_rejected(self):
        deployment = self.run_case("shadow", True, False, True)
        target, _, baseline, _ = deployment.renders
        for name, change in (
            ("network", lambda c: c["networks"]["https-edge"].update(internal=False)),
            ("volume", lambda c: c["volumes"]["postgres_data"].update(name="replacement")),
            ("port", lambda c: c["services"]["frontend"]["ports"][0].update(host_ip="0.0.0.0")),
            ("runtime", lambda c: c["services"]["core-api"]["environment"].update(AI_ETA_MODE="ai-first")),
            ("empty origin", lambda c: c["services"]["core-api"]["environment"].update(BROWSER_SESSION_ORIGIN="")),
            ("environment extension prefix", lambda c: c["services"]["core-api"]["environment"].update({"x-extra": "1"})),
        ):
            with self.subTest(change=name):
                changed = copy.deepcopy(target)
                change(changed)
                with self.assertRaisesRegex(InvalidRelease, "Release changes"):
                    compare_projects(baseline, changed, deployment.apps)

    def test_rollback_uses_frozen_configuration_if_runtime_replaced_after_mutation(self):
        deployment = RealComposeDeployment(self.store, "rule", False)
        original = deployment.docker

        def replace(*args, **kwargs):
            result = original(*args, **kwargs)
            if "up" in args:
                deployment.runtime.write_bytes(b"JWT_SECRET=replacement")
            return result

        with patch.object(deployment, "docker", side_effect=replace):
            with self.assertRaisesRegex(InvalidRelease, "Previous runtime restored"):
                deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.assertEqual(len(deployment.used_snapshots), 4)
        for snapshot in deployment.used_snapshots:
            self.assertEqual(snapshot["services"]["core-api"]["environment"]["JWT_SECRET"], "synthetic-$$literal")
        self.assertIsNotNone(deployment.load_state()["current"]["legacy"])

    def test_existing_container_drift_blocks_first_pull(self):
        deployment = RealComposeDeployment(self.store, "rule", False)
        _, image, container = RunningConfigurationTests.fixture()

        def verify(call, config, ids):
            # Use the real rendered override values and simulate a running container configured
            # with those values except for one formerly accepted credential.
            spec = config["services"]["core-api"]
            container["Config"]["Env"] = [f"{key}={value}" for key, value in spec["environment"].items()]
            container["Config"]["Env"].append("PATH=/usr/bin")
            container["Config"]["Env"] = [
                "JWT_SECRET=previous_fixture" if entry.startswith("JWT_SECRET=") else entry
                for entry in container["Config"]["Env"]
            ]
            verify_container("core-api", container, spec, image, config, application=True)

        with patch.object(deployment, "verify", side_effect=verify):
            with self.assertRaisesRegex(InvalidRelease, "differs in Env"):
                deployment.apply(B, A, manifest_sha256=manifest_sha(B))
        self.assertEqual(deployment.operations, [])

    def test_real_compose_resource_values_match_engine_inspection(self):
        source = """
services:
  core-api:
    image: synthetic-local
    mem_limit: 512m
    mem_reservation: 128m
    memswap_limit: 768m
    cpus: 0.5
    pids_limit: 128
    cpu_shares: 512
    cpuset: "0-2"
    shm_size: 96m
    ulimits:
      nofile: 1024
    deploy:
      resources:
        limits: {cpus: '0.5', memory: 512m, pids: 128}
        reservations: {memory: 128m}
"""
        env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "USERPROFILE", "HOME", "DOCKER_CONFIG")
               if key in os.environ}
        result = subprocess.run(
            ["docker", "compose", "-f", "-", "config", "--format", "json"],
            env=env | {"COMPOSE_DISABLE_ENV_FILE": "1"}, input=source, text=True, capture_output=True,
            check=True, timeout=30,
        )
        rendered = json.loads(result.stdout)["services"]["core-api"]
        spec, image, container = RunningConfigurationTests.fixture()
        spec.update({key: value for key, value in rendered.items()
                     if key not in {"command", "entrypoint", "networks"}})
        container["HostConfig"].update(
            Memory=536_870_912, MemoryReservation=134_217_728, MemorySwap=805_306_368,
            NanoCpus=500_000_000, CpuShares=512, PidsLimit=128, CpusetCpus="0,1,2", ShmSize=100_663_296,
            Ulimits=[{"Name": "nofile", "Soft": 1024, "Hard": 1024}],
        )
        verify_container("core-api", container, spec, image, {}, application=True)


class RunningConfigurationTests(unittest.TestCase):
    @staticmethod
    def fixture():
        spec = {
            "image": "unused-fixture",
            "environment": {"JWT_SECRET": "fixture-approved", "AI_ETA_MODE": None, "ETA_MODEL_PATH": "/m/model"},
            "command": ["node", "dist/server.js"],
            "init": True, "stop_grace_period": "30s", "restart": "unless-stopped",
            "healthcheck": {"test": ["CMD", "node", "ready"], "interval": "10s", "timeout": "5s"},
            "logging": {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}},
            "volumes": [{"type": "bind", "source": "/approved/model", "target": "/m/model", "read_only": True}],
            "ports": [{"target": 80, "published": "5173", "host_ip": "127.0.0.1", "protocol": "tcp"}],
            "networks": {"test": {"gw_priority": 1, "ipv4_address": "172.31.0.2"}},
        }
        image = {
            "Env": ["PATH=/usr/bin", "JWT_SECRET=image-default", "AI_ETA_MODE=image-default"],
            "Entrypoint": ["docker-entrypoint.sh"], "Cmd": ["npm", "start"], "User": "node", "WorkingDir": "/app",
            "Healthcheck": {"Test": ["CMD", "node", "default"], "Interval": 5_000_000_000, "Retries": 3},
            "ExposedPorts": {"3000/tcp": {}},
        }
        ports = {"80/tcp": [{"HostIp": "127.0.0.1", "HostPort": "5173"}]}
        container_id = "a" * 64
        container = {
            "Id": container_id, "Name": "/fixture-core-api-1",
            "Config": {"Hostname": container_id[:12],
                       "Env": ["PATH=/usr/bin", "JWT_SECRET=fixture-approved", "ETA_MODEL_PATH=/m/model"],
                       "Entrypoint": ["docker-entrypoint.sh"], "Cmd": ["node", "dist/server.js"],
                       "User": "node", "WorkingDir": "/app", "StopTimeout": 30,
                       "ExposedPorts": {"3000/tcp": {}, "80/tcp": {}},
                       "Healthcheck": {"Test": ["CMD", "node", "ready"], "Interval": 10_000_000_000,
                                       "Timeout": 5_000_000_000, "Retries": 3}},
            "HostConfig": {"PortBindings": ports, "Init": True, "NetworkMode": "fixture_test",
                           "RestartPolicy": {"Name": "unless-stopped", "MaximumRetryCount": 0},
                           "LogConfig": {"Type": "json-file", "Config": {"max-size": "10m", "max-file": "3"}}},
            "NetworkSettings": {"Ports": ports, "Networks": {
                "fixture_test": {"NetworkID": "test-network", "Aliases": ["fixture-core-api-1", "core-api"],
                                 "GwPriority": 1, "IPAddress": "172.31.0.2"},
            }},
            "Mounts": [{"Type": "bind", "Source": "/approved/model", "Destination": "/m/model",
                        "RW": False, "Propagation": "rprivate"}],
        }
        return spec, image, container

    def test_matches_image_defaults_and_compose_overrides(self):
        spec, image, container = self.fixture()
        verify_container("core-api", container, spec, image, {}, application=True)
        spec["entrypoint"] = ["/bin/sh", "-c", "exec node dist/server.js"]
        spec["command"] = None
        container["Config"]["Entrypoint"] = spec["entrypoint"]
        container["Config"]["Cmd"] = None
        verify_container("core-api", container, spec, image, {}, application=True)

    def test_new_image_defaults_cannot_change_application_behavior(self):
        controller = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        controller.apps = {"core-api": "core"}
        config = {"services": {"core-api": {}}}
        old_ids = {"core": DIGESTS[0]}
        new_ids = {"core": DIGESTS[1]}
        old = {"Env": ["NODE_VERSION=22.1.0"]}
        newer_node = {"Env": ["NODE_VERSION=22.2.0"]}
        with patch.object(controller, "image_config", side_effect={DIGESTS[0]: old, DIGESTS[1]: newer_node}.__getitem__):
            controller.compare_image_runtime(config, old_ids, new_ids)
        previous_app_setting = {"Env": ["NODE_VERSION=22.1.0", "APP_FEATURE=enabled"]}
        for new_env in (
            ["NODE_VERSION=22.2.0", "APP_FEATURE=enabled", "APP_EXTRA=enabled"],
            ["NODE_VERSION=22.2.0"],
            ["NODE_VERSION=22.2.0", "APP_FEATURE=disabled"],
        ):
            with self.subTest(new_env=new_env):
                changed = {"Env": new_env}
                with patch.object(controller, "image_config", side_effect={DIGESTS[0]: previous_app_setting, DIGESTS[1]: changed}.__getitem__):
                    with self.assertRaisesRegex(InvalidRelease, "changes the image runtime defaults"):
                        controller.compare_image_runtime(config, old_ids, new_ids)

    def test_frontend_accepts_acme_version_metadata_in_both_release_directions(self):
        controller = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        controller.apps = {"frontend": "frontend"}
        config = {"services": {"frontend": {}}}
        old_ids = {"frontend": DIGESTS[0]}
        new_ids = {"frontend": DIGESTS[1]}
        old = {"Env": ["NGINX_VERSION=1.27.5", "ACME_VERSION=2.9.0"]}
        new = {"Env": ["NGINX_VERSION=1.30.9", "ACME_VERSION=2.10.0"]}
        with patch.object(controller, "image_config", side_effect={DIGESTS[0]: old, DIGESTS[1]: new}.__getitem__):
            controller.compare_image_runtime(config, old_ids, new_ids)
            controller.compare_image_runtime(config, new_ids, old_ids)

    def test_frontend_acme_metadata_exception_preserves_application_environment_checks(self):
        controller = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        controller.apps = {"frontend": "frontend"}
        old_ids = {"frontend": DIGESTS[0]}
        new_ids = {"frontend": DIGESTS[1]}
        image = {"Env": ["ACME_VERSION=2.9.0"]}
        for old_value, new_value in ((None, "enabled"), ("enabled", None), ("enabled", "disabled")):
            old_config = {"services": {"frontend": {"environment": {}}}}
            new_config = {"services": {"frontend": {"environment": {}}}}
            if old_value is not None:
                old_config["services"]["frontend"]["environment"]["APP_FEATURE"] = old_value
            if new_value is not None:
                new_config["services"]["frontend"]["environment"]["APP_FEATURE"] = new_value
            with self.subTest(old_value=old_value, new_value=new_value):
                with self.assertRaisesRegex(InvalidRelease, "changes frontend runtime configuration"):
                    compare_projects(old_config, new_config, {"frontend"})

        configured_acme = {"services": {"frontend": {"environment": {"ACME_VERSION": "application-value"}}}}
        other_image = {"Env": ["ACME_VERSION=3.0.0"]}
        with patch.object(controller, "image_config", side_effect={DIGESTS[0]: image, DIGESTS[1]: other_image}.__getitem__):
            controller.compare_image_runtime(configured_acme, old_ids, new_ids)

    def test_non_frontend_services_do_not_ignore_acme_version_metadata(self):
        controller = Deployment(Path("/synthetic"), Path("/synthetic/runtime"), "rule", None, 0)
        controller.apps = {"core-api": "core"}
        config = {"services": {"core-api": {}}}
        old_ids = {"core": DIGESTS[0]}
        new_ids = {"core": DIGESTS[1]}
        old = {"Env": ["ACME_VERSION=2.9.0"]}
        new = {"Env": ["ACME_VERSION=2.10.0"]}
        with patch.object(controller, "image_config", side_effect={DIGESTS[0]: old, DIGESTS[1]: new}.__getitem__):
            with self.assertRaisesRegex(InvalidRelease, "changes the image runtime defaults"):
                controller.compare_image_runtime(config, old_ids, new_ids)

    def test_rejects_running_environment_credentials_and_host_configuration_drift(self):
        spec, image, baseline = self.fixture()
        for name, change, message in (
            ("added env", lambda c: c["Config"]["Env"].append("AI_ETA_MODE=ai-first"), "Env"),
            ("image default", lambda c: c["Config"]["Env"].remove("PATH=/usr/bin"), "Env"),
            ("credential", lambda c: c["Config"]["Env"].__setitem__(1, "JWT_SECRET=wrong-fixture"), "Env"),
            ("bind", lambda c: c["Mounts"][0].update(Source="/replacement"), "mounts"),
            ("bind permissions", lambda c: c["Mounts"][0].update(RW=True), "mounts"),
            ("port", lambda c: c["HostConfig"]["PortBindings"]["80/tcp"][0].update(HostIp="0.0.0.0"), "port"),
            ("command", lambda c: c["Config"].update(Cmd=["other"]), "Cmd"),
            ("restart", lambda c: c["HostConfig"]["RestartPolicy"].update(Name="always"), "restart"),
            ("stop timeout", lambda c: c["Config"].update(StopTimeout=0), "shutdown grace period"),
            ("privilege", lambda c: c["HostConfig"].update(Privileged=True), "Privileged"),
            ("health", lambda c: c["Config"]["Healthcheck"].update(Timeout=0), "Healthcheck"),
        ):
            with self.subTest(change=name):
                actual = copy.deepcopy(baseline)
                change(actual)
                with self.assertRaisesRegex(InvalidRelease, message) as failure:
                    verify_container("core-api", actual, spec, image, {}, application=True)
                self.assertNotIn("fixture-approved", str(failure.exception))
                self.assertNotIn("wrong-fixture", str(failure.exception))

    def test_service_level_resource_limits_match(self):
        spec, image, container = self.fixture()
        spec.update(
            mem_limit="536870912", mem_reservation="134217728", memswap_limit="-1", mem_swappiness=35,
            cpu_quota=50_000, cpu_period=75_000, cpu_shares=512, cpuset="0-3,5",
            cpu_rt_period=100_000, cpu_rt_runtime=2_000, pids_limit=128,
            oom_kill_disable=True, oom_score_adj=200, shm_size="100663296",
            blkio_config={"weight": 450}, device_cgroup_rules=["c 1:3 rwm"],
            ulimits={"nofile": {"soft": 512, "hard": 1024}, "core": {}},
        )
        container["HostConfig"].update(
            Memory=536_870_912, MemoryReservation=134_217_728, MemorySwap=-1, MemorySwappiness=35,
            CpuQuota=50_000, CpuPeriod=75_000, CpuShares=512, CpusetCpus="5,0,1-3",
            CpuRealtimePeriod=100_000, CpuRealtimeRuntime=2_000, PidsLimit=128,
            OomKillDisable=True, OomScoreAdj=200, ShmSize=100_663_296,
            BlkioWeight=450, DeviceCgroupRules=["c 1:3 rwm"],
            Ulimits=[{"Name": "core", "Soft": 0, "Hard": 0}, {"Name": "nofile", "Soft": 512, "Hard": 1024}],
        )
        verify_container("core-api", container, spec, image, {}, application=True)

    def test_deploy_resources_map_to_limits_and_reservations(self):
        spec, image, container = self.fixture()
        spec["deploy"] = {"resources": {
            "limits": {"memory": "536870912", "cpus": "0.5", "pids": 128},
            "reservations": {"memory": "134217728"},
        }}
        container["HostConfig"].update(
            Memory=536_870_912, MemoryReservation=134_217_728,
            MemorySwap=1_073_741_824, NanoCpus=500_000_000, PidsLimit=128,
        )
        verify_container("core-api", container, spec, image, {}, application=True)
        for field, replacement in (("Memory", 268_435_456), ("NanoCpus", 250_000_000), ("PidsLimit", 64)):
            for value in (None, replacement):
                with self.subTest(field=field, value=value):
                    changed = copy.deepcopy(container)
                    changed["HostConfig"][field] = value
                    with self.assertRaisesRegex(InvalidRelease, f"differs in {field}"):
                        verify_container("core-api", changed, spec, image, {}, application=True)
        container["HostConfig"]["CpuQuota"] = -1
        with self.assertRaisesRegex(InvalidRelease, "differs in CpuQuota"):
            verify_container("core-api", container, spec, image, {}, application=True)

    def test_default_and_unlimited_resource_representations(self):
        spec, image, container = self.fixture()
        for defaults in (
            {},
            dict(Memory=0, MemoryReservation=0, MemorySwap=0, NanoCpus=0, CpuQuota=0, CpuPeriod=0,
                 CpuShares=0, CpusetCpus="", PidsLimit=None, MemorySwappiness=None, OomKillDisable=False, ShmSize=0),
            dict(MemorySwap=-1, CpuQuota=-1, CpuPeriod=100_000, PidsLimit=-1, MemorySwappiness=-1,
                 OomKillDisable=None, ShmSize=67_108_864),
            dict(PidsLimit=0),
        ):
            with self.subTest(defaults=defaults):
                baseline = copy.deepcopy(container)
                baseline["HostConfig"].update(defaults)
                verify_container("core-api", baseline, spec, image, {}, application=True)

        spec.update(mem_limit="536870912", pids_limit=-1, cpu_quota=-1)
        container["HostConfig"]["Memory"] = 536_870_912
        for swap in (0, 1_073_741_824):
            container["HostConfig"]["MemorySwap"] = swap
            verify_container("core-api", container, spec, image, {}, application=True)
        for swap in (-1, 536_870_912, 805_306_368):
            container["HostConfig"]["MemorySwap"] = swap
            with self.assertRaisesRegex(InvalidRelease, "differs in MemorySwap"):
                verify_container("core-api", container, spec, image, {}, application=True)

    def test_removed_other_limits_are_rejected(self):
        spec, image, container = self.fixture()
        for key, value, field in (
            ("mem_reservation", "134217728", "MemoryReservation"),
            ("cpu_quota", 50_000, "CpuQuota"),
            ("cpu_period", 75_000, "CpuPeriod"),
            ("cpu_shares", 512, "CpuShares"),
            ("cpuset", "0-2", "CpusetCpus"),
            ("oom_score_adj", 200, "OomScoreAdj"),
            ("oom_kill_disable", True, "OomKillDisable"),
            ("mem_swappiness", 35, "MemorySwappiness"),
        ):
            with self.subTest(field=field), self.assertRaisesRegex(InvalidRelease, f"differs in {field}"):
                verify_container("gps-worker", container, spec | {key: value}, image, {}, application=True)

    def test_rejects_additional_running_resource_and_oom_drift(self):
        spec, image, container = self.fixture()
        controls = {
            "MemoryReservation": 134_217_728, "MemorySwap": 536_870_912, "CpuQuota": 50_000, "CpuPeriod": 50_000,
            "CpuShares": 1024, "CpusetCpus": "0-2", "CpuRealtimePeriod": 100_000, "CpuRealtimeRuntime": 1_000,
            "MemorySwappiness": 0, "OomScoreAdj": -200, "OomKillDisable": True, "ShmSize": 33_554_432,
            "BlkioWeight": 450, "Ulimits": [{"Name": "nofile", "Soft": 512, "Hard": 1024}],
            "DeviceCgroupRules": ["c 1:3 rwm"],
        }
        for field, value in controls.items():
            with self.subTest(field=field), self.assertRaisesRegex(InvalidRelease, f"differs in {field}"):
                actual = copy.deepcopy(container)
                actual["HostConfig"][field] = value
                verify_container("frontend", actual, spec, image, {}, application=True)

    def test_unmapped_resource_controls_fail_closed(self):
        spec, image, container = self.fixture()
        for field, value in (
            ("CpusetMems", "0"), ("CpuCount", 2), ("CpuPercent", 50), ("IOMaximumBandwidth", 1_000_000),
            ("BlkioWeightDevice", [{"Path": "/dev/fixture", "Weight": 500}]),
            ("BlkioDeviceReadBps", [{"Path": "/dev/fixture", "Rate": 1_000_000}]),
        ):
            with self.subTest(field=field), self.assertRaisesRegex(InvalidRelease, f"unsupported resource control {field}"):
                actual = copy.deepcopy(container)
                actual["HostConfig"][field] = value
                verify_container("frontend", actual, spec, image, {}, application=True)
        for overrides in (
            {"deploy": {"resources": {"reservations": {"cpus": "0.5"}}}},
            {"deploy": {"resources": {"reservations": {"devices": [{"capabilities": ["gpu"]}]}}}},
            {"blkio_config": {"device_read_bps": [{"path": "/dev/fixture", "rate": 1_000_000}]}},
        ):
            with self.subTest(overrides=overrides), self.assertRaisesRegex(InvalidRelease, "Unsupported Compose resource"):
                verify_container("frontend", container, spec | overrides, image, {}, application=True)

    def test_rejects_changed_running_network(self):
        spec, _, container = self.fixture()
        project = {"networks": {"test": {"name": "fixture_test"}}}
        actual = {"fixture_test": {"Id": "test-network"}}
        verify_endpoints("core-api", container, spec, project, actual)
        container["NetworkSettings"]["Networks"]["fixture_test"]["IPAddress"] = "172.31.0.3"
        with self.assertRaisesRegex(InvalidRelease, "network endpoint"):
            verify_endpoints("core-api", container, spec, project, actual)

    def test_rollback_accepts_inactive_application_with_approved_configuration(self):
        spec, image, container = self.fixture()
        container["NetworkSettings"]["Ports"] = None
        endpoint = container["NetworkSettings"]["Networks"]["fixture_test"]
        endpoint.update(IPAddress="", NetworkID="", IPAMConfig={"IPv4Address": "172.31.0.2"})
        project = {"networks": {"test": {"name": "fixture_test"}}}
        verify_container("core-api", container, spec, image, project, application=True, active=False)
        verify_endpoints("core-api", container, spec, project, {}, active=False)

    def test_rejects_changed_running_infrastructure_resources(self):
        spec = {"name": "fixture", "networks": {"test": {"name": "fixture_test", "internal": True}},
                "volumes": {"pg": {"name": "fixture_pg"}}}
        network = {"Driver": "bridge", "Internal": True, "Scope": "local", "Attachable": False,
                   "Labels": {"com.docker.compose.project": "fixture", "com.docker.compose.network": "test"}}
        volume = {"Driver": "local", "Scope": "local",
                  "Labels": {"com.docker.compose.project": "fixture", "com.docker.compose.volume": "pg"}}
        verify_networks(spec, {"fixture_test": network})
        verify_volumes(spec, {"fixture_pg": volume})
        with self.assertRaisesRegex(InvalidRelease, "network policy"):
            verify_networks(spec, {"fixture_test": network | {"Internal": False}})
        with self.assertRaisesRegex(InvalidRelease, "volume policy"):
            verify_volumes(spec, {"fixture_pg": volume | {"Options": {"device": "/replacement"}}})


if __name__ == "__main__":
    unittest.main()
