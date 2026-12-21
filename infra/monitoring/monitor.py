#!/usr/bin/env python3
"""Read-only, on-VM snapshot of the approved Azure Compose project."""

import argparse
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time


PROJECT = "logistics-delivery-cloud"
SERVICES = ("postgres", "redis", "rabbitmq", "core-api", "frontend",
            "outbox-publisher", "gps-worker", "notification-runner")
WORK = ("tracking.locations", "logistics.notifications", "logistics.notifications.ready")
RETRY = tuple(f"{prefix}.retry.{n}" for prefix in
              ("tracking.locations", "logistics.notifications") for n in range(1, 4))
DEAD = ("tracking.locations.dead", "logistics.notifications.dlq")
QUEUES = WORK + RETRY + DEAD
MAX_OUTPUT_BYTES = 1024 * 1024
MAX_JSON_DEPTH = 32

# Fixed destinations, GET only, no redirects or proxy configuration. Return a
# bounded response for validation; the caller never prints response bodies.
HTTP = """
const http = require('http');
const deadline = setTimeout(() => process.exit(124), Number(process.argv[2]));
const req = http.get(process.argv[1], res => {
  let body = '';
  res.setEncoding('utf8');
  res.on('error', () => process.exit(1));
  res.on('aborted', () => process.exit(1));
  res.on('data', chunk => {
    body += chunk;
    if (body.length > 4096) process.exit(1);
  });
  res.on('end', () => {
    clearTimeout(deadline);
    console.log(JSON.stringify({code: res.statusCode, body}));
  });
});
req.on('error', () => process.exit(1));
"""

# Only the resolved mode is emitted, never the container environment.
MODE = """
const c = require('./dist/ai-eta-config.js');
const config = c.readAiEtaConfig(process.env);
if (config.kind === 'enabled' && config.mode === 'shadow' && config.origin !== 'http://ai-eta:8000') {
  console.log('invalid-origin');
} else {
  console.log(config.kind === 'invalid' ? 'invalid' : c.effectiveAiEtaMode(config));
}
"""

AGGREGATES = {
    "outbox": ("pending retrying failed oldest_pending_seconds", """
        SELECT count(*) FILTER (WHERE status='PENDING'),
               count(*) FILTER (WHERE status='PENDING' AND retry_count>0),
               count(*) FILTER (WHERE status='FAILED'),
               COALESCE(GREATEST(0, floor(extract(epoch FROM (now()-min(created_at)
                   FILTER (WHERE status='PENDING'))))), 0)::bigint
        FROM outbox_messages WHERE status IN ('PENDING','FAILED')"""),
    "gps": ("processed_last_5m", """
        SELECT count(*) FROM gps_processed_events
        WHERE processed_at >= now()-interval '5 minutes'"""),
    "notification": ("pending processing sent retry_wait dead unknown expired_leases", """
        SELECT count(*) FILTER (WHERE status='PENDING'),
               count(*) FILTER (WHERE status='PROCESSING'),
               count(*) FILTER (WHERE status='SENT'),
               count(*) FILTER (WHERE status='RETRY_WAIT'),
               count(*) FILTER (WHERE status='DEAD'),
               count(*) FILTER (WHERE status='UNKNOWN'),
               count(*) FILTER (WHERE status='PROCESSING' AND lease_until<now())
        FROM notification_deliveries"""),
    "notification_handoffs": ("pending initial_active retrying", """
        SELECT count(*),
               count(*) FILTER (WHERE publish_attempts=1 AND claim_token IS NOT NULL
                   AND lease_until>CURRENT_TIMESTAMP),
               count(*) FILTER (WHERE publish_attempts>1 OR (publish_attempts=1
                   AND (claim_token IS NULL OR lease_until<=CURRENT_TIMESTAMP)))
        FROM notification_handoffs WHERE status='PENDING'"""),
    "notification_attempts_5m": ("success transient_failure permanent_failure unknown abandoned", """
        SELECT count(*) FILTER (WHERE outcome='SUCCESS'),
               count(*) FILTER (WHERE outcome='TRANSIENT_FAILURE'),
               count(*) FILTER (WHERE outcome='PERMANENT_FAILURE'),
               count(*) FILTER (WHERE outcome='UNKNOWN'),
               count(*) FILTER (WHERE phase='ABANDONED')
        FROM notification_attempts WHERE finished_at >= now()-interval '5 minutes'"""),
}


class ProbeError(Exception):
    """Only fixed, safe diagnostic messages are carried by this exception."""


def require(condition):
    if not condition:
        raise ProbeError("malformed or unexpected response")


def run(command, timeout):
    # Bound captured stdout before decoding or parsing. Discard stderr instead
    # of retaining possible credentials or diagnostics in memory or on disk.
    try:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except OSError:
        raise ProbeError("probe could not execute") from None
    output = []

    def read_output():
        try:
            with process.stdout:
                output.append(process.stdout.read(MAX_OUTPUT_BYTES + 1))
        except OSError:
            return

    reader = threading.Thread(target=read_output, daemon=True)
    deadline = time.monotonic() + timeout
    try:
        reader.start()
        reader.join(timeout)
        if reader.is_alive():
            raise ProbeError("probe timed out")
        if not output:
            raise ProbeError("probe output unavailable")
        if len(output[0]) > MAX_OUTPUT_BYTES:
            raise ProbeError("probe output exceeds size limit")
        process.wait(timeout=max(0, deadline-time.monotonic()))
        if process.returncode in (124, 137):
            raise ProbeError("probe timed out or was interrupted")
        if process.returncode:
            raise ProbeError("probe command failed")
        try:
            return output[0].decode("utf-8").strip()
        except UnicodeError:
            raise ProbeError("malformed or unexpected response") from None
    except subprocess.TimeoutExpired:
        raise ProbeError("probe timed out") from None
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


def load_json(raw, limit=MAX_OUTPUT_BYTES):
    require(isinstance(raw, str) and len(raw) <= limit and len(raw.encode("utf-8")) <= limit)
    # Reject excessive nesting before calling the JSON parser, ignoring brackets
    # inside escaped or quoted strings.
    depth = 0
    quoted = False
    escaped = False
    for char in raw:
        if quoted:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
        elif char == '"':
            quoted = True
        elif char in "[{":
            depth += 1
            require(depth <= MAX_JSON_DEPTH)
        elif char in "]}":
            depth -= 1
            require(depth >= 0)
    return json.loads(raw, parse_constant=lambda _: require(False))


def count(value):
    require(type(value) is int and value >= 0)
    return value


def percent(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?%", value))
    number = float(value[:-1])
    require(math.isfinite(number))
    return number


def memory_bytes(value):
    require(isinstance(value, str))
    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)(B|KiB|MiB|GiB|TiB|PiB)", value)
    require(match is not None)
    unit = ("B", "KiB", "MiB", "GiB", "TiB", "PiB").index(match[2])
    return int(float(match[1]) * 1024**unit)


def cpu_ticks():
    fields = Path("/proc/stat").read_text().splitlines()[0].split()
    require(fields[0] == "cpu" and len(fields) >= 9)
    ticks = [int(item) for item in fields[1:9]]  # guest time is already included
    return sum(ticks), ticks[3] + ticks[4]


def host_cpu():
    before, idle_before = cpu_ticks()
    time.sleep(1)
    after, idle_after = cpu_ticks()
    total, idle = after-before, idle_after-idle_before
    require(total > 0 and 0 <= idle <= total)
    return round(100 * (total-idle) / total, 1)


def host_memory():
    values = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        fields = line.split()
        if fields[0] in ("MemTotal:", "MemAvailable:"):
            require(len(fields) == 3 and fields[2] == "kB")
            values[fields[0]] = int(fields[1]) * 1024
    total, available = values["MemTotal:"], values["MemAvailable:"]
    require(total > 0 and 0 <= available <= total)
    return {"total_bytes": total, "available_bytes": available,
            "used_percent": round(100 * (total-available) / total, 1)}


def disk_usage(path):
    stat = os.statvfs(path)
    total = stat.f_blocks * stat.f_frsize
    available = stat.f_bavail * stat.f_frsize
    used = total - stat.f_bfree * stat.f_frsize
    require(total > 0 and used >= 0 and available >= 0 and used+available > 0)
    return {"total_bytes": total, "available_bytes": available,
            "used_percent": round(100 * used / (used+available), 1)}


class Monitor:
    def __init__(self, args, runner=run):
        self.args = args
        self.runner = runner
        self.results = []
        self.ids = {}
        self.running = set()
        self.shadow_verified = False

    def add(self, name, status, message, **metrics):
        self.results.append(dict(check=name, status=status, message=message, metrics=metrics))

    def probe(self, name, action):
        try:
            action()
        except ProbeError as error:
            self.add(name, "unknown", str(error))
        except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, AttributeError, RecursionError):
            self.add(name, "unknown", "malformed or unavailable observation")

    def docker(self, *args):
        return self.runner(["docker", "--host", "unix:///var/run/docker.sock", *args], self.args.timeout)

    def exec(self, service, *args):
        if service not in self.running:
            raise ProbeError("required container is not available for probe")
        # The image-native timeout ends the exec process even if the Docker
        # client disconnects first. SIGKILL prevents a stuck probe ignoring TERM.
        return self.docker("exec", self.ids[service], "timeout", "-s", "KILL",
                           str(self.args.timeout-1), *args)

    def threshold(self, name, metrics, warning, message="observed"):
        self.add(name, "warning" if warning else "ok", message, **metrics)

    def host(self):
        def cpu():
            value = host_cpu()
            self.threshold("vm.cpu", {"used_percent": value}, value >= self.args.cpu_warn)

        def memory():
            values = host_memory()
            self.threshold("vm.memory", values, values["used_percent"] >= self.args.memory_warn)

        def disk(name, path):
            values = disk_usage(path)
            self.threshold(name, values, values["used_percent"] >= self.args.disk_warn)

        def docker_disk():
            path = self.docker("info", "--format", "{{.DockerRootDir}}")
            require(os.path.isabs(path) and "\n" not in path)
            disk("docker.disk", path)

        self.probe("vm.cpu", cpu)
        self.probe("vm.memory", memory)
        self.probe("vm.disk", lambda: disk("vm.disk", "/"))
        self.probe("docker.disk", docker_disk)

    def discover(self):
        output = self.docker("ps", "-a", "--no-trunc", "--filter",
                             f"label=com.docker.compose.project={PROJECT}",
                             "--filter", "label=com.docker.compose.oneoff=False",
                             "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}')
        found = {}
        for line in output.splitlines():
            fields = line.split()
            require(len(fields) == 2 and re.fullmatch(r"[a-f0-9]{64}", fields[0]))
            identifier, service = fields
            if service in SERVICES + ("ai-eta",):
                require(service not in found)
                found[service] = identifier
        self.ids = found
        self.add("docker.discovery", "ok", "project containers discovered")

    def state(self, service):
        name = f"container.{service}"
        if service not in self.ids:
            optional = service == "ai-eta" and self.args.mode == "rule"
            self.add(name, "ok" if optional else "failed", "optional AI absent" if optional else "required container missing")
            return
        if service == "ai-eta" and self.args.mode == "rule":
            self.add(name, "warning", "AI container present in Rule mode")
            return
        fields = self.docker("inspect", "--type", "container", "--format",
                             '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} '
                             '{{.State.StartedAt}} {{.RestartCount}}', self.ids[service]).split()
        require(len(fields) == 4)
        state, health, started, restarts = fields
        require(state in ("created", "running", "paused", "restarting", "removing", "exited", "dead")
                and health in ("none", "starting", "healthy", "unhealthy"))
        metrics = {"restarts": count(int(restarts))}
        if state != "running":
            self.add(name, "failed", "container is " + state, **metrics)
            return
        timestamp = dt.datetime.fromisoformat(started.replace("Z", "+00:00"))
        uptime = (dt.datetime.now(dt.timezone.utc)-timestamp).total_seconds()
        require(uptime >= 0)
        metrics["uptime_seconds"] = int(uptime)
        self.running.add(service)
        status = "failed" if health == "unhealthy" else "warning" if health == "starting" else "ok"
        self.add(name, status, "running; Docker health " + health, **metrics)

    def stats(self, service):
        raw = self.docker("stats", "--no-stream", "--format", "{{json .}}", self.ids[service])
        data = load_json(raw)
        cpu, memory = percent(data["CPUPerc"]), percent(data["MemPerc"])
        require(memory <= 100 and isinstance(data["MemUsage"], str))
        used, limit = map(memory_bytes, data["MemUsage"].split(" / "))
        require(limit > 0)
        self.threshold(f"resources.{service}", {"cpu_percent": cpu, "memory_percent": memory,
                                                 "memory_used_bytes": used, "memory_limit_bytes": limit},
                       cpu >= self.args.container_cpu_warn or memory >= self.args.memory_warn)

    def mode(self):
        self.shadow_verified = False
        value = self.exec("core-api", "node", "-e", MODE)
        require(value in ("rule", "shadow", "ai-first", "invalid", "invalid-origin"))
        self.shadow_verified = value == "shadow" and self.args.mode == "shadow"
        if value == "invalid-origin":
            self.add("core.mode", "failed", "Shadow inference origin differs from approved endpoint")
            return
        self.add("core.mode", "ok" if value == self.args.mode else "failed",
                 "effective mode matches" if value == self.args.mode else "effective mode differs or is invalid")

    def http(self, name, service, url, expected):
        response = load_json(self.exec(service, "node", "-e", HTTP, url,
                                        str((self.args.timeout-2)*1000)), 32768)
        code = response["code"]
        require(type(code) is int and 100 <= code <= 599)
        if code != 200:
            self.add(name, "failed", "HTTP probe returned non-200", http_status=code)
            return
        body = response["body"]
        require(isinstance(body, str) and len(body) <= 4096)
        if isinstance(expected, dict):
            parsed = load_json(body, 16384)
            require(isinstance(parsed, dict) and all(parsed.get(k) == v for k, v in expected.items()))
        else:
            require(body == expected)
        self.add(name, "ok", "expected health response", http_status=code)

    def redis(self):
        require(self.exec("redis", "redis-cli", "ping") == "PONG")
        self.add("redis.ping", "ok", "PONG received")

    def rabbit(self):
        self.exec("rabbitmq", "rabbitmq-diagnostics", "-q", "-t", str(self.args.timeout-2), "ping")
        self.add("rabbitmq.ping", "ok", "node responded")

    def postgres(self):
        require(self.query("SELECT 1") == "1")
        self.add("postgres.query", "ok", "read-only SQL responded")

    def query(self, sql):
        # The container expands its own user/database values; credentials are
        # never passed from the host or included in the output. Enforce server
        # read-only transactions and a server-side timeout as well as CLI timeout.
        connection_seconds = min(3, self.args.timeout-2)
        statement_ms = (self.args.timeout-1-connection_seconds)*1000
        return self.exec("postgres", "sh", "-c",
                         'export PGCONNECT_TIMEOUT="$1"; '
                         'export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=$2"; '
                         'exec psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$3"',
                         "monitor", str(connection_seconds), str(statement_ms), sql)

    def aggregate(self, name):
        keys, sql = AGGREGATES[name]
        fields = self.query(sql).split("|")
        keys = keys.split()
        require(len(fields) == len(keys) and all(re.fullmatch(r"[0-9]+", field) for field in fields))
        values = dict(zip(keys, map(int, fields)))
        warning = (values.get("pending", 0) >= self.args.backlog_warn
                   or values.get("retrying", 0) >= self.args.retry_warn
                   or values.get("retry_wait", 0) >= self.args.retry_warn
                   or values.get("transient_failure", 0) >= self.args.retry_warn
                   or values.get("oldest_pending_seconds", 0) >= self.args.age_warn
                   or any(values.get(key, 0) >= self.args.failed_warn
                          for key in ("failed", "dead", "unknown", "expired_leases", "permanent_failure", "abandoned")))
        self.threshold(name, values, warning, "aggregate snapshot")

    def queues(self):
        raw = self.exec("rabbitmq", "rabbitmqctl", "-q", "-t", str(self.args.timeout-2), "list_queues", "-p", "/",
                        "name", "messages_ready", "messages_unacknowledged", "consumers", "--formatter", "json")
        rows = load_json(raw)
        require(isinstance(rows, list))
        found = {}
        duplicates = set()
        incomplete = False
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("name"), str):
                incomplete = True
                continue
            name = row["name"]
            if name not in QUEUES:
                continue
            if name in found:
                duplicates.add(name)
            found[name] = row
        if incomplete:
            self.add("rabbitmq.queues", "unknown", "incomplete queue inventory")
        for name in QUEUES:
            check = "queue." + name
            if name not in found:
                self.add(check, "unknown" if incomplete else "failed",
                         "queue presence unclear" if incomplete else "expected queue missing")
            elif name in duplicates:
                self.add(check, "unknown", "duplicate queue observation")
            else:
                self.probe(check, lambda: self.queue(name, found[name]))

    def queue(self, name, row):
        consumers = count(row["consumers"])
        check = "queue." + name
        try:
            values = {key: count(row[key]) for key in ("messages_ready", "messages_unacknowledged")}
        except (ProbeError, KeyError):
            if name in WORK and consumers == 0:
                self.add(check, "failed", "no work queue consumers; depth unavailable", consumers=consumers)
                return
            raise
        values["consumers"] = consumers
        depth = values["messages_ready"] + values["messages_unacknowledged"]
        limit = self.args.retry_warn if name in RETRY else self.args.failed_warn if name in DEAD else self.args.backlog_warn
        if name in WORK and values["consumers"] == 0:
            self.add(check, "failed", "no work queue consumers", **values)
        else:
            self.threshold(check, values, depth >= limit, "queue snapshot")

    def collect(self):
        self.host()
        self.probe("docker.discovery", self.discover)
        if not any(r["check"] == "docker.discovery" and r["status"] == "ok" for r in self.results):
            return self.results
        for service in SERVICES + ("ai-eta",):
            self.probe(f"container.{service}", lambda: self.state(service))
            if service in self.running:
                self.probe(f"resources.{service}", lambda: self.stats(service))
        self.probe("core.mode", self.mode)
        self.probe("postgres.query", self.postgres)
        postgres_ready = self.results[-1]["status"] == "ok"
        checks = [
            ("core.http", "core-api", "http://127.0.0.1:3000/health", {"status": "ok", "service": "core-api"}),
            ("frontend.http", "core-api", "http://frontend/health", "ok\n"),
            ("frontend.proxy", "core-api", "http://frontend/api/v1/health", {"status": "ok", "service": "core-api"}),
            ("gps.readiness", "gps-worker", "http://127.0.0.1:3001/health", {"status": "ok", "service": "gps-worker"}),
        ]
        if postgres_ready:
            checks.append(("core.db", "core-api", "http://127.0.0.1:3000/health/db", {"status": "ok", "service": "postgres"}))
        else:
            self.add("core.db", "unknown", "PostgreSQL probe unavailable; Core DB health deferred")
        if self.args.mode == "shadow":
            if self.shadow_verified and "ai-eta" in self.running:
                checks.append(("ai.readiness", "core-api", "http://ai-eta:8000/readyz", {"status": "ready"}))
            else:
                self.add("ai.readiness", "unknown", "Shadow configuration or AI container unavailable")
        for name, service, url, expected in checks:
            self.probe(name, lambda: self.http(name, service, url, expected))
        self.probe("redis.ping", self.redis)
        self.probe("rabbitmq.ping", self.rabbit)
        self.probe("rabbitmq.queues", self.queues)
        for name in AGGREGATES:
            self.probe(name, lambda: self.aggregate(name))
        return self.results


def positive_int(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def percentage(value):
    number = float(value)
    if not 0 < number <= 100:
        raise argparse.ArgumentTypeError("must be between 0 and 100")
    return number


def timeout_seconds(value):
    number = int(value)
    if not 4 <= number <= 300:
        raise argparse.ArgumentTypeError("must be between 4 and 300 seconds")
    return number


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        # argparse embeds rejected values and unknown options in its errors.
        raise ProbeError("invalid command arguments; use --help")


def arguments(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    parser = SafeArgumentParser(prog="monitor.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("--mode", required=True, choices=("rule", "shadow"))
    parser.add_argument("--json", action="store_true", help="emit JSON instead of text")
    parser.add_argument("--timeout", type=timeout_seconds, default=10, help="seconds per Docker command (4–300)")
    parser.add_argument("--cpu-warn", type=percentage, default=85)
    parser.add_argument("--memory-warn", type=percentage, default=85)
    parser.add_argument("--disk-warn", type=percentage, default=80)
    parser.add_argument("--container-cpu-warn", type=positive_int, default=100, help="Docker CPU percent (100 = one CPU)")
    parser.add_argument("--backlog-warn", type=positive_int, default=100)
    parser.add_argument("--retry-warn", type=positive_int, default=10)
    parser.add_argument("--failed-warn", type=positive_int, default=1)
    parser.add_argument("--age-warn", type=positive_int, default=300, help="oldest pending Outbox seconds")
    try:
        return parser.parse_args(argv)
    except ProbeError as error:
        if "--json" in argv:
            print(json.dumps({"status": "failed", "exit_code": 2, "message": str(error)}))
        else:
            print(str(error), file=sys.stderr)
        raise SystemExit(2) from None


def report(args, results):
    statuses = {row["status"] for row in results}
    status, code = next((status, code) for status, code in
                        (("failed", 2), ("unknown", 3), ("warning", 1), ("ok", 0)) if status in statuses)
    summary = {"mode": args.mode, "status": status, "exit_code": code,
               "observed_at": dt.datetime.now(dt.timezone.utc).isoformat(), "checks": results}
    if args.json:
        print(json.dumps(summary, allow_nan=False))
    else:
        print(f"{PROJECT} | {args.mode} | {status.upper()} | {summary['observed_at']}")
        for row in results:
            metrics = " ".join(f"{key}={value}" for key, value in row["metrics"].items())
            print(f"{row['status'].upper():7} {row['check']}: {row['message']} {metrics}".rstrip())
    return code


def main(argv=None):
    args = arguments(argv)
    return report(args, Monitor(args).collect())


if __name__ == "__main__":
    raise SystemExit(main())
