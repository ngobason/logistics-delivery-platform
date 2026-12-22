"""Pull and converge the existing Azure Compose project from an approved release."""

import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import time
from contextlib import contextmanager
from functools import wraps
from pathlib import Path

from manifest import DIGEST, MODEL, REPOS, SHA, SOURCE, InvalidRelease, keys, matches, parse_json, read_json, require, validate
from runtime import (
    compare_projects, effective_project, image_runtime, verify_container, verify_endpoints, verify_networks,
    verify_volumes,
)

PROJECT = "logistics-delivery-cloud"
STORE = Path("/var/lib/logistics-delivery")
RUNTIME = Path("/etc/logistics-delivery/cloud.env")
BASE_FILES = ["compose.yaml", "compose.gps.yaml", "compose.notification.yaml"]
APP_IMAGES = {
    "core-api": "core", "gps-worker": "core", "outbox-publisher": "core",
    "notification-runner": "core", "frontend": "frontend", "ai-eta": "ai-eta",
}
INFRA = ("postgres", "redis", "rabbitmq")
FQDN = r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}"
CONTROLLER_DIR = Path(__file__).resolve().parents[2]
RELEASE_FILES = ["compose.cloud.release.yaml", "compose.cloud.release.ai-eta.yaml"]


def protected(path, directory=False, private=False):
    require(path.is_absolute() and path.resolve(strict=True) == path, "Expected a canonical protected path.")
    info = path.stat()
    mode = stat.S_IMODE(info.st_mode)
    require(info.st_uid == 0 and not mode & (0o077 if private else 0o022),
            "Expected a root-owned protected path.")
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode),
            "Unexpected protected path type.")
    for parent in path.parents:
        info = parent.stat()
        require(info.st_uid == 0 and not info.st_mode & 0o022, "Protected path has an untrusted parent.")
    return path


@contextmanager
def deployment_lock(path):
    import fcntl

    with path.open("a+b") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise InvalidRelease("Another release operation holds the deployment lock.") from error
        yield lock.fileno()


def save_state(path, state):
    # Keep the pointer and interruption journal in one durable replacement.
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temp:
        pending = Path(temp.name)
        try:
            json.dump(state, temp)
            temp.flush()
            os.fsync(temp.fileno())
            temp.close()
            os.replace(pending, path)
            if os.name == "posix":
                descriptor = os.open(path.parent, os.O_DIRECTORY)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        finally:
            pending.unlink(missing_ok=True)


def compose_files(mode, https):
    files = BASE_FILES.copy()
    if mode == "shadow":
        files += ["compose.ai-eta.yaml", "compose.cloud.ai-eta.yaml"]
    if https:
        files.append("compose.https.yaml")
    return files + ["compose.cloud.yaml"]


def release_env(images):
    return {f"RELEASE_{name.upper().replace('-', '_')}_IMAGE": ref for name, ref in images.items()}


MAPS_ENV = {"MAPS_PROVIDER", "AZURE_MAPS_SUBSCRIPTION_KEY", "AZURE_MAPS_TILE_MONTHLY_LIMIT",
            "AZURE_MAPS_ROUTE_MONTHLY_LIMIT", "AZURE_MAPS_TILE_PER_MINUTE"}
MAPS_IMAGE_LABEL = "org.logistics-delivery.external-providers"


def check_maps_environment(services):
    for name, spec in services.items():
        env = spec.get("environment") or {}
        keys = {key for key in env if key == "MAPS_PROVIDER" or key.startswith("AZURE_MAPS_")}
        require("VITE_EXTERNAL_PROVIDERS" not in env, "Cloud provider mode must be a build input.")
        if name != "core-api":
            require(not keys, "Maps runtime inputs must be isolated to Core API.")
            continue
        # Historical disabled-provider releases have none of the new inputs.
        if not keys:
            continue
        require(keys == MAPS_ENV and env.get("MAPS_PROVIDER") in ("disabled", "azure"),
                "Unexpected Maps runtime configuration.")
        credential = env["AZURE_MAPS_SUBSCRIPTION_KEY"]
        require(isinstance(credential, str) and
                (not credential or re.fullmatch(r"[!-~]{1,256}", credential)) and
                (env["MAPS_PROVIDER"] != "azure" or bool(credential)), "Invalid Maps runtime credential configuration.")
        for key in MAPS_ENV - {"MAPS_PROVIDER", "AZURE_MAPS_SUBSCRIPTION_KEY"}:
            value = env[key]
            require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,6}", value)
                    and int(value) <= 1_000_000, "Invalid Maps usage limit.")


def check_rendered(config, mode, https, images):
    services = config["services"]
    selected = {service for service, name in APP_IMAGES.items() if name in images}
    require(config["name"] == PROJECT and set(services) == set(INFRA) | selected,
            "Unexpected Compose project or service set.")
    require(set(config["volumes"]) == {"postgres_data", "redis_data", "rabbitmq_data"},
            "Unexpected persistent volume set.")
    networks = config["networks"]
    expected_networks = {"default"} | ({"ai-eta-inference"} if mode == "shadow" else set())
    if https:
        expected_networks.add("https-edge")
    require(set(networks) == expected_networks and
            all(networks[name].get("internal") is True for name in expected_networks - {"default"}),
            "Unexpected private networks.")
    for service in selected:
        spec = services[service]
        require(spec.get("image") == images[APP_IMAGES[service]] and not spec.get("build")
                and spec.get("pull_policy") == "never", "Unexpected application image or build policy.")
    for service, spec in services.items():
        require(service == "frontend" or not spec.get("ports"), "Unexpected published service port.")
        expected = expected_networks if service == "core-api" else (
            {"ai-eta-inference"} if service == "ai-eta" else {"default"}
        )
        require(set(spec["networks"]) == expected, "Unexpected service network membership.")
    ports = services["frontend"]["ports"]
    require(len(ports) == 1 and str(ports[0]["published"]) == "5173" and ports[0]["target"] == 80
            and ports[0]["host_ip"] == "127.0.0.1" and ports[0]["protocol"] == "tcp",
            "Unexpected frontend binding.")
    core = services["core-api"]["environment"]
    require(core.get("AI_ETA_ENABLED") == "false" and core.get("GEOCODING_PROVIDER") == "disabled"
            and core.get("AI_ETA_MODE") == ("shadow" if mode == "shadow" else None),
            "Cloud Rule authority or geocoding policy differs.")
    check_maps_environment(services)
    notification = services["notification-runner"]
    require(notification["environment"]["NODE_ENV"] == "test" and notification["restart"] == "no"
            and notification["environment"]["RABBITMQ_VHOST"] == "/"
            and services["rabbitmq"]["environment"]["RABBITMQ_NODENAME"] == "rabbit@rabbitmq",
            "Cloud Mock Notification or broker policy differs.")
    if mode == "shadow":
        ai = services["ai-eta"]
        mount, = ai["volumes"]
        require(core.get("AI_ETA_URL") == "http://ai-eta:8000" and mount["type"] == "bind"
                and mount["target"] == "/models/hgb-b-mae.joblib" and mount["read_only"] is True
                and mount["bind"]["create_host_path"] is False, "Unexpected Shadow inference mount.")
        return Path(mount["source"])
    return None



def fingerprint(data):
    return hashlib.sha256(data).hexdigest()


def runtime_values(config):
    # The JSON serializer escapes dollars for Compose reuse; Engine sees literal values.
    if isinstance(config, dict):
        return {key: runtime_values(value) for key, value in config.items()}
    if isinstance(config, list):
        return [runtime_values(value) for value in config]
    return config.replace("$$", "$") if isinstance(config, str) else config


def runtime_operation(method):
    @wraps(method)
    def run(self, *args, **kwargs):
        with tempfile.TemporaryDirectory(prefix="operation-", dir=self.store) as directory:
            self.scratch = Path(directory)
            self.runtime_input = protected(self.runtime, private=True).read_bytes()
            self.runtime_snapshot = self.scratch / "cloud.env"
            self.runtime_snapshot.write_bytes(self.runtime_input)
            return method(self, *args, **kwargs)

    return run

class Deployment:
    def __init__(self, store, runtime, mode, https_host, lock):
        self.store = store
        self.runtime = runtime
        self.mode = mode
        self.https = https_host
        self.lock = lock
        self.apps = {service: name for service, name in APP_IMAGES.items()
                     if service != "ai-eta" or mode == "shadow"}
        self.state_path = store / "state.json"
        self.env = {
            "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root",
            "COMPOSE_DISABLE_ENV_FILE": "1", "COMPOSE_IGNORE_ORPHANS": "1",
            "CLOUD_CORE_IMAGE_TAG": "release-overlay",
        }

    def run(self, args, *, stage, env=None, timeout=60, check=True):
        try:
            result = subprocess.run(args, env=self.env | (env or {}), stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                                    timeout=timeout, pass_fds=(self.lock,))
        except subprocess.TimeoutExpired as error:
            raise InvalidRelease(f"{stage} timed out.") from error
        if check:
            require(result.returncode == 0, f"{stage} failed.")
        return result.stdout.strip() if result.returncode == 0 else None

    def docker(self, *args, **kwargs):
        return self.run(["docker", "--host", "unix:///var/run/docker.sock", *args], **kwargs)

    def directory(self, revision):
        require(matches(SHA, revision), "Expected a full source commit SHA.")
        return protected(self.store / "releases" / revision, directory=True)

    def source_inputs(self, slot):
        directory = self.directory(slot["revision"])
        paths = [directory / name for name in compose_files(self.mode, self.https)]
        # The source-built baseline predates the release overlay.
        overlay_root = directory if slot["legacy"] is None else CONTROLLER_DIR
        paths += [overlay_root / name for name in (RELEASE_FILES if self.mode == "shadow" else RELEASE_FILES[:1])]
        return {path.name: protected(path).read_bytes() for path in paths}

    def staged_manifest(self, revision):
        path = protected(self.directory(revision) / "release-manifest.json")
        with path.open("rb") as source:
            raw = source.read(16385)
        manifest = validate(parse_json(raw), revision)
        return fingerprint(raw), manifest["images"]

    def approve_slot(self, revision, legacy=None):
        identity, images = self.staged_manifest(revision) if legacy is None else (None, None)
        slot = {"revision": revision, "legacy": legacy, "manifest": identity, "images": images, "effective": None}
        slot["compose"] = {name: fingerprint(data) for name, data in self.source_inputs(slot).items()}
        return slot

    def checked_sources(self, slot):
        if slot["legacy"] is None:
            identity, images = self.staged_manifest(slot["revision"])
            require(identity == slot["manifest"] and images == slot["images"], "Accepted release manifest differs.")
        sources = self.source_inputs(slot)
        require({name: fingerprint(data) for name, data in sources.items()} == slot["compose"],
                "Accepted release Compose inputs differ.")
        return sources

    def compose(self, slot, images):
        root = self.directory(slot["revision"])
        sources = self.checked_sources(slot)
        snapshot = Path(tempfile.mkdtemp(dir=self.scratch))
        args = ["compose", "--project-directory", str(root), "--env-file", str(self.runtime_snapshot), "-p", PROJECT]
        for name, data in sources.items():
            path = snapshot / name
            path.write_bytes(data)
            args.extend(["-f", str(path)])
        result = self.docker(*args, "config", "--format", "json", env=release_env(images), stage="Compose validation")
        config = effective_project(json.loads(result))
        runtime_config = runtime_values(config)
        model_path = check_rendered(runtime_config, self.mode, self.https, images)
        if model_path is not None:
            self.check_model(model_path)
        require(not {"configs", "secrets"} & config.keys() and
                all(not {"env_file", "label_file", "extends", "provider"} & spec.keys()
                    for spec in config["services"].values()), "Unsupported external Compose inputs.")
        frozen = snapshot / "effective.json"
        frozen.write_text(json.dumps(config), encoding="utf-8")
        args = ["compose", "--project-directory", str(root), "-p", PROJECT, "-f", str(frozen)]

        def call(*command, **kwargs):
            return self.docker(*args, *command, **kwargs)

        roundtrip = json.loads(call("config", "--format", "json", stage="Frozen Compose validation"))
        require(effective_project(roundtrip) == config, "Frozen Compose configuration differs.")
        return call, runtime_config

    def require_runtime(self, state):
        accepted = state["runtime"]
        require(accepted is None or fingerprint(self.runtime_input) == accepted,
                "Protected runtime inputs differ from the accepted baseline.")
        require(protected(self.runtime, private=True).read_bytes() == self.runtime_input,
                "Protected runtime inputs changed during this operation.")

    def check_model(self, path):
        protected(path)
        require(not path.is_relative_to(self.store / "releases"), "Store the frozen model outside release archives.")
        require(path.stat().st_size == MODEL["size_bytes"], "Frozen model size differs.")
        with path.open("rb") as source:
            require(hashlib.file_digest(source, "sha256").hexdigest() == MODEL["sha256"],
                    "Frozen model checksum differs.")

    def images(self, slot):
        names = set(self.apps.values())
        legacy = slot["legacy"]
        if legacy is None:
            refs = slot["images"]
            return {name: refs[name] for name in REPOS if name in names}
        require(keys(legacy, names), "Invalid baseline image inventory.")
        require(all(matches(DIGEST, value) for value in legacy.values()), "Invalid baseline image ID.")
        return {name: f"logistics-rollback-{name}:{legacy[name][7:]}" for name in REPOS if name in names}

    def image_ids(self, slot, refs):
        ids = {}
        frontend_mode = None
        if slot["legacy"] is None:
            source = self.checked_sources(slot)["compose.cloud.yaml"]
            modes = re.findall(rb"(?m)^[ \t]+VITE_EXTERNAL_PROVIDERS: (disabled|azure)[ \t]*\r?$", source)
            require(len(modes) == 1, "Unexpected Cloud frontend provider build input.")
            frontend_mode = modes[0].decode("ascii")
        for name, ref in refs.items():
            details = self.docker("image", "inspect", "--format",
                                  "{{json .Id}} {{.Os}} {{.Architecture}} {{json .Config.Labels}}",
                                  ref, stage=f"Local {name} image lookup")
            image_id, operating_system, architecture, raw_labels = details.split(" ", 3)
            image_id = json.loads(image_id)
            require(matches(DIGEST, image_id) and (operating_system, architecture) == ("linux", "amd64"),
                    "Unexpected local application image platform or ID.")
            if slot["legacy"] is None:
                labels = json.loads(raw_labels) or {}
                require(labels.get("org.opencontainers.image.revision") == slot["revision"]
                        and labels.get("org.opencontainers.image.source") == SOURCE,
                        "Image source metadata differs from the manifest.")
                if name == "frontend":
                    require(labels.get(MAPS_IMAGE_LABEL) == frontend_mode,
                            "Frontend provider metadata differs from approved Cloud build input.")
            else:
                require(image_id == slot["legacy"][name], "Retained baseline image ID differs.")
            ids[name] = image_id
        return ids

    def containers(self, *, infrastructure_only=False):
        ids = self.docker("ps", "--all", "--quiet", "--filter", f"label=com.docker.compose.project={PROJECT}",
                          "--filter", "label=com.docker.compose.oneoff=False", stage="Existing project lookup").split()
        require(ids and all(matches(r"[0-9a-f]{12,64}", item) for item in ids), "Existing Compose project not found.")
        output = self.docker("inspect", "--type", "container", *ids, stage="Existing container inspection")
        result = {}
        for container in json.loads(output):
            service = container["Config"]["Labels"]["com.docker.compose.service"]
            if infrastructure_only and service not in INFRA:
                continue
            require(service not in result, "Expected one container per cloud service.")
            result[service] = container
        expected = set(INFRA) if infrastructure_only else set(self.apps) | set(INFRA)
        require(set(result) == expected, "Existing project service set differs from selected mode.")
        return result

    def image_config(self, image_id):
        require(matches(DIGEST, image_id), "Invalid Docker image ID.")
        result = self.docker("image", "inspect", "--format", "{{json .Config}}", image_id,
                             stage="Local image configuration lookup")
        return json.loads(result)

    def compare_image_runtime(self, config, old_ids, new_ids):
        version_metadata = {"NODE_VERSION", "YARN_VERSION", "PYTHON_VERSION", "PYTHON_SHA256", "NGINX_VERSION",
                            "NJS_VERSION", "NJS_RELEASE", "PKG_RELEASE", "DYNPKG_RELEASE"}
        defaults = {image: self.image_config(image) for image in set(old_ids.values()) | set(new_ids.values())}
        for name, key in self.apps.items():
            spec = config["services"][name]
            old = image_runtime(spec, defaults[old_ids[key]])
            new = image_runtime(spec, defaults[new_ids[key]])
            ignored_metadata = version_metadata | ({"ACME_VERSION"} if name == "frontend" else set())
            for settings in (old, new):
                settings["Env"] = {key: value for key, value in settings["Env"].items()
                                    if key not in ignored_metadata or key in (spec.get("environment") or {})}
            require(old == new, f"Release changes the image runtime defaults for {name}.")

    def inspect_running(self, ids, config, *, infrastructure_only=False, require_application_ready=True):
        containers = self.containers(infrastructure_only=infrastructure_only)
        networks = [spec["name"] for spec in config["networks"].values()]
        output = self.docker("network", "inspect", *networks, stage="Existing project network inspection")
        actual_networks = {network["Name"]: network for network in json.loads(output)}
        verify_networks(config, actual_networks)
        volumes = [spec["name"] for spec in config["volumes"].values()]
        output = self.docker("volume", "inspect", *volumes, stage="Existing project volume inspection")
        verify_volumes(config, {volume["Name"]: volume for volume in json.loads(output)})
        defaults = {image: self.image_config(image) for image in {container["Image"] for container in containers.values()}}
        for name, container in containers.items():
            spec = config["services"][name]
            state = container["State"]
            application = name in self.apps
            active = state["Running"] and not state["Restarting"]
            if not application or require_application_ready:
                require(active and (state.get("Health") or {}).get("Status", "healthy") == "healthy",
                        f"{name} is not healthy.")
            if application:
                require(container["Image"] == ids[self.apps[name]], f"Unexpected running image for {name}.")
            verify_endpoints(name, container, spec, config, actual_networks, active=active)
            verify_container(name, container, spec, defaults[container["Image"]], config,
                             application=application, active=active)
        if "ai-eta" in containers and containers["ai-eta"]["State"]["Running"]:
            self.verify_mounted_model(containers["ai-eta"]["Id"])
        return tuple(containers[name]["Id"] for name in INFRA)

    def verify_mounted_model(self, container):
        # Verify the actual bind mount inode, including after a host-path replacement.
        self.docker("exec", container, "python", "-c",
                    "import hashlib,sys; from pathlib import Path; p=Path('/models/hgb-b-mae.joblib');"
                    "data=p.open('rb'); sys.exit(not(p.stat().st_size==int(sys.argv[1]) and "
                    "hashlib.file_digest(data,'sha256').hexdigest()==sys.argv[2]))",
                    str(MODEL["size_bytes"]), MODEL["sha256"], stage="Mounted frozen model verification")

    def probe(self, code, url, *options):
        args = ["curl", "--disable", "--noproxy", "*", "--silent", "--connect-timeout", "2", "--max-time", "3",
                "--output", "/dev/null", "--write-out", "%{http_code}", *options, url]
        for attempt in range(10):
            if self.run(args, stage="HTTP probe", check=False) == str(code):
                return
            if attempt < 9:
                time.sleep(1)
        raise InvalidRelease(f"HTTP readiness probe expected {code}.")

    def verify(self, call, config, ids):
        infrastructure = self.inspect_running(ids, config)
        self.probe(200, "http://127.0.0.1:5173/")
        self.probe(200, "http://127.0.0.1:5173/api/v1/health")
        urls = ["http://127.0.0.1:3000/health/db"]
        if self.mode == "shadow":
            urls.append("http://ai-eta:8000/readyz")
        call("exec", "-T", "core-api", "node", "-e",
             "Promise.all(process.argv.slice(1).map(async url=>{"
             "const r=await fetch(url,{signal:AbortSignal.timeout(3000)});"
             "if(r.status!==200) throw new Error('probe');})).catch(()=>process.exit(1))", *urls,
             stage="Core dependency and private inference readiness")
        if self.https:
            for port, code, path in ((443, 200, "/"), (443, 401, "/api/v1/shipments?limit=1"), (80, 308, "/")):
                scheme = "https" if port == 443 else "http"
                self.probe(code, f"{scheme}://{self.https}{path}", "--resolve", f"{self.https}:{port}:127.0.0.1")
        return infrastructure

    def converge(self, call, config, ids, infrastructure):
        options = ("up", "-d", "--no-deps", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120")
        backend = [name for name in self.apps if name != "frontend"]
        call(*options, *backend, stage="Application backend update", timeout=300)
        # Always re-resolve core-api after backend convergence, even if the frontend digest is unchanged.
        call(*options, "--force-recreate", "frontend", stage="Frontend upstream refresh", timeout=180)
        require(self.verify(call, config, ids) == infrastructure, "Infrastructure containers changed during deployment.")

    def verify_inbox_schema(self, postgres):
        sql = Path(__file__).with_name("check-inbox-schema.sql").read_text(encoding="utf-8")
        result = self.docker(
            "exec", postgres, "timeout", "-s", "KILL", "8s", "sh", "-ec",
            'export PGCONNECT_TIMEOUT=2 PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=3000"; '
            'exec psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
            "--", sql, stage="Customer Inbox schema probe", timeout=10, check=False,
        )
        require(result == "t", "Customer Inbox schema check failed. Verify migration 006 on the managed database.")

    def prepare(self, slot):
        refs = self.images(slot)
        call, config = self.compose(slot, refs)
        self.bind_effective(slot, config)
        return refs, call, config

    @staticmethod
    def bind_effective(slot, config):
        identity = fingerprint(json.dumps(config, sort_keys=True, separators=(",", ":")).encode("utf-8"))
        require(slot["effective"] is None or slot["effective"] == identity, "Accepted effective Compose configuration differs.")
        slot["effective"] = identity

    def baseline(self, revision):
        self.directory(revision)
        containers = self.containers()
        ids = {name: containers[service]["Image"] for service, name in self.apps.items()}
        require(all(containers[service]["Image"] == ids[name] for service, name in self.apps.items()),
                "Existing Core services do not share one image.")
        return self.approve_slot(revision, ids)

    def load_state(self):
        fields = ("current", "previous", "pending")
        if not self.state_path.exists() and not self.state_path.is_symlink():
            return {"schema": 1, "mode": self.mode, "https_host": self.https, "runtime": None, "accepted": {},
                    **dict.fromkeys(fields)}
        state = read_json(protected(self.state_path, private=True), limit=1024 * 1024)
        require(keys(state, ("schema", "mode", "https_host", "runtime", "accepted", *fields))
                and type(state["schema"]) is int and state["schema"] == 1
                and state["mode"] == self.mode and state["https_host"] == self.https
                and matches(r"[0-9a-f]{64}", state["runtime"]) and state["current"] is not None
                and isinstance(state["accepted"], dict),
                "Deployment state or selected topology differs.")
        expected_sources = compose_files(self.mode, self.https) + (RELEASE_FILES if self.mode == "shadow" else RELEASE_FILES[:1])

        def check_slot(slot):
            require(keys(slot, ("revision", "legacy", "manifest", "images", "compose", "effective"))
                    and matches(SHA, slot["revision"]) and matches(r"[0-9a-f]{64}", slot["effective"])
                    and keys(slot["compose"], expected_sources)
                    and all(matches(r"[0-9a-f]{64}", digest) for digest in slot["compose"].values()),
                    "Invalid accepted release state.")
            if slot["legacy"] is None:
                require(matches(r"[0-9a-f]{64}", slot["manifest"]), "Invalid accepted manifest identity.")
                validate({"schema": 1, "source_revision": slot["revision"], "images": slot["images"],
                          "model": MODEL}, slot["revision"])
            else:
                require(slot["manifest"] is None and slot["images"] is None, "Invalid source-built baseline state.")
                self.images(slot)

        for revision, slot in state["accepted"].items():
            check_slot(slot)
            require(revision == slot["revision"] and slot["legacy"] is None, "Invalid accepted release inventory.")
        for field in fields:
            slot = state[field]
            if slot is None:
                continue
            check_slot(slot)
            if slot["legacy"] is None:
                require(state["accepted"].get(slot["revision"]) == slot, "Recorded release differs from the accepted inventory.")
        return state

    @runtime_operation
    def apply(self, revision, baseline_revision, *, manifest_sha256, preflight=False):
        state = self.load_state()
        require(state["pending"] is None, "Interrupted release recorded. Recover with rollback before applying.")
        require(matches(r"[0-9a-f]{64}", manifest_sha256), "Expected the approved release manifest SHA-256.")
        self.require_runtime(state)
        require((baseline_revision is None) == (state["current"] is not None),
                "Supply --baseline only for the first managed deployment.")
        current = state["current"] or self.baseline(baseline_revision)
        target = state["accepted"].get(revision) or self.approve_slot(revision)
        self.checked_sources(target)
        require(target["manifest"] == manifest_sha256, "Staged manifest differs from the approved SHA-256.")
        require(current["legacy"] is not None or current["revision"] != target["revision"],
                "Revision is already current. Use verify.")
        refs, call, config = self.prepare(target)
        old_refs, old_call, old_config = self.prepare(current)
        compare_projects(old_config, config, self.apps)
        old_ids = current["legacy"] if state["current"] is None else self.image_ids(current, old_refs)
        infrastructure = self.verify(old_call, old_config, old_ids)
        self.require_runtime(state)
        self.verify_inbox_schema(infrastructure[0])
        if preflight:
            return
        for name, ref in refs.items():
            self.docker("pull", "--quiet", "--platform", "linux/amd64", ref, stage=f"{name} image pull", timeout=300)
        ids = self.image_ids(target, refs)
        self.compare_image_runtime(config, old_ids, ids)
        for name, image_id in ids.items():
            self.docker("image", "tag", image_id, f"logistics-retained-{name}:{refs[name].split(':')[-1]}",
                        stage=f"Retain release {name} image")
        require(self.inspect_running(old_ids, old_config) == infrastructure,
                "Existing runtime changed during image staging.")
        if state["current"] is None:
            for name, ref in old_refs.items():
                self.docker("image", "tag", old_ids[name], ref, stage=f"Retain baseline {name} image")
            self.image_ids(current, old_refs)
        self.require_runtime(state)
        self.checked_sources(current)
        self.checked_sources(target)
        self.verify_inbox_schema(infrastructure[0])
        state["accepted"][revision] = target
        state.update(current=current, pending=target, runtime=fingerprint(self.runtime_input))
        save_state(self.state_path, state)
        try:
            self.converge(call, config, ids, infrastructure)
            self.require_runtime(state)
            self.checked_sources(current)
            self.checked_sources(target)
        except (OSError, ValueError, KeyError, TypeError) as failure:
            try:
                self.converge(old_call, old_config, old_ids, infrastructure)
            except (OSError, ValueError, KeyError, TypeError) as error:
                raise InvalidRelease("Release and automatic rollback failed. Pending recovery retained.") from error
            state["pending"] = None
            save_state(self.state_path, state)
            detail = str(failure) if isinstance(failure, InvalidRelease) else "Release verification failed."
            raise InvalidRelease(f"{detail} Previous runtime restored and verified.") from None
        state.update(current=target, previous=current, pending=None)
        save_state(self.state_path, state)

    @runtime_operation
    def rollback(self):
        state = self.load_state()
        self.require_runtime(state)
        recovering = state["pending"] is not None
        target = state["current"] if recovering else state["previous"]
        require(target is not None, "No retained rollback target.")
        refs, call, config = self.prepare(target)
        ids = self.image_ids(target, refs)
        if recovering:
            infrastructure = self.inspect_running(ids, config, infrastructure_only=True)
        else:
            current = state["current"]
            current_refs, _, current_config = self.prepare(current)
            compare_projects(current_config, config, self.apps)
            infrastructure = self.inspect_running(self.image_ids(current, current_refs), current_config,
                                                  require_application_ready=False)
        self.require_runtime(state)
        self.checked_sources(target)
        self.verify_inbox_schema(infrastructure[0])
        if not recovering:
            state["pending"] = target
            save_state(self.state_path, state)
        self.converge(call, config, ids, infrastructure)
        self.require_runtime(state)
        self.checked_sources(target)
        if not recovering:
            state.update(current=target, previous=state["current"])
        state["pending"] = None
        save_state(self.state_path, state)

    @runtime_operation
    def verify_current(self):
        state = self.load_state()
        self.require_runtime(state)
        require(state["pending"] is None and state["current"] is not None, "No verified current release; check recovery state.")
        slot = state["current"]
        refs, call, config = self.prepare(slot)
        infrastructure = self.verify(call, config, self.image_ids(slot, refs))
        self.verify_inbox_schema(infrastructure[0])
        self.require_runtime(state)
        self.checked_sources(slot)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("rule", "shadow"), required=True)
    parser.add_argument("--https-host", help="Existing restricted HTTPS hostname, when enabled")
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("preflight", "apply"):
        sub = commands.add_parser(command)
        sub.add_argument("revision")
        sub.add_argument("--manifest-sha256", required=True, help="SHA-256 of the manifest from the approved publication run")
        sub.add_argument("--baseline", help="Full deployed source-build revision, first cutover only")
        if command == "apply":
            sub.add_argument("--schema-compatible", action="store_true", required=True)
    commands.add_parser("verify")
    commands.add_parser("rollback").add_argument("--schema-compatible", action="store_true", required=True)
    args = parser.parse_args()
    try:
        require(os.name == "posix" and os.geteuid() == 0, "Run as root on the existing Ubuntu VM.")
        require(not args.https_host or matches(FQDN, args.https_host), "Expected an HTTPS DNS hostname.")
        protected(STORE, directory=True, private=True)
        protected(RUNTIME, private=True)
        os.umask(0o077)
        with deployment_lock(STORE / "release.lock") as descriptor:
            deployment = Deployment(STORE, RUNTIME, args.mode, args.https_host, descriptor)
            if args.command in ("preflight", "apply"):
                deployment.apply(args.revision, args.baseline, manifest_sha256=args.manifest_sha256,
                                 preflight=args.command == "preflight")
            elif args.command == "verify":
                deployment.verify_current()
            else:
                deployment.rollback()
        print(f"Release {args.command} passed.")
    except InvalidRelease as error:
        parser.exit(1, f"{error}\n")
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"Release operation failed ({type(error).__name__}). Check recovery state.\n")
    except KeyboardInterrupt:
        parser.exit(130, "Interrupted. Check recovery state before another apply.\n")


if __name__ == "__main__":
    main()
