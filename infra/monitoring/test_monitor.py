"""Synthetic snapshots only: no Docker daemon, database, or network access."""

import contextlib
import datetime as dt
import io
import itertools
import json
import shutil
import sqlite3
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

import monitor


SECRET = "synthetic-secret-customer-gps-token"


class Fixture:
    def __init__(self, mode="rule"):
        self.mode = mode
        services = monitor.SERVICES + (("ai-eta",) if mode == "shadow" else ())
        self.ids = {name: f"{index:064x}" for index, name in enumerate(services, 1)}
        self.states = {}
        self.responses = {}
        self.aggregate = {name: "|".join("0" for _ in keys.split())
                          for name, (keys, _) in monitor.AGGREGATES.items()}
        self.queues = [dict(name=name, messages_ready=0, messages_unacknowledged=0,
                            consumers=int(name in monitor.WORK)) for name in monitor.QUEUES]
        self.queue_response = None
        self.postgres_response = "1"
        self.stats = {"CPUPerc": "2.5%", "MemPerc": "1.2%", "MemUsage": "12MiB / 1GiB", "Name": SECRET}
        self.commands = []
        self.discovery_error = None

    def __call__(self, command, timeout):
        self.commands.append(command)
        assert command[:3] == ["docker", "--host", "unix:///var/run/docker.sock"]
        action, *args = command[3:]
        if action == "info":
            return "/var/lib/docker"
        if action == "ps":
            if self.discovery_error:
                raise self.discovery_error
            return "\n".join(f"{identifier} {service}" for service, identifier in self.ids.items())
        if action == "inspect":
            service = next(name for name, identifier in self.ids.items() if identifier == args[-1])
            timestamp = (dt.datetime.now(dt.timezone.utc)-dt.timedelta(seconds=120)).isoformat()
            return self.states.get(service, f"running healthy {timestamp} 0")
        if action == "stats":
            return json.dumps(self.stats)
        assert action == "exec"
        _, wrapper, signal_flag, signal, seconds, executable, *params = args
        assert (wrapper, signal_flag, signal, seconds) == ("timeout", "-s", "KILL", str(timeout-1))
        if executable == "node":
            if params[1] == monitor.MODE:
                return self.mode
            url = params[2]
            if url in self.responses:
                result = self.responses[url]
                if isinstance(result, Exception):
                    raise result
                return result
            if url == "http://frontend/health":
                body = "ok\n"
            elif url.endswith("/readyz"):
                body = json.dumps({"status": "ready", "secret": SECRET})
            else:
                service = "postgres" if url.endswith("/health/db") else "gps-worker" if ":3001" in url else "core-api"
                body = json.dumps({"status": "ok", "service": service, "database": SECRET})
            return json.dumps({"code": 200, "body": body})
        if executable == "redis-cli":
            return "PONG"
        if executable == "rabbitmq-diagnostics":
            assert params[:3] == ["-q", "-t", str(timeout-2)]
            return "Ping succeeded"
        if executable == "rabbitmqctl":
            assert params[:3] == ["-q", "-t", str(timeout-2)]
            if self.queue_response is not None:
                if isinstance(self.queue_response, Exception):
                    raise self.queue_response
                return self.queue_response
            return json.dumps(self.queues + [dict(name=SECRET, messages_ready=2, consumers=1)])
        assert executable == "sh"
        assert "default_transaction_read_only=on" in params[1]
        assert 'PGCONNECT_TIMEOUT="$1"' in params[1]
        assert "statement_timeout=$2" in params[1]
        assert "psql -X -w -qAt -v ON_ERROR_STOP=1" in params[1]
        assert int(params[3]) >= 2 and int(params[4]) > 0
        assert int(params[3])*1000 + int(params[4]) <= (timeout-1)*1000
        sql = params[-1]
        if sql == "SELECT 1":
            if isinstance(self.postgres_response, Exception):
                raise self.postgres_response
            return self.postgres_response
        return next(self.aggregate[name] for name, (_, query) in monitor.AGGREGATES.items() if query == sql)


class MonitorTests(unittest.TestCase):
    def snapshot(self, fixture, mode="rule", options=()):
        args = monitor.arguments(["--mode", mode, *options])
        disk = dict(total_bytes=100, available_bytes=90, used_percent=10)
        memory = dict(total_bytes=100, available_bytes=90, used_percent=10)
        with patch.object(monitor, "host_cpu", return_value=10), \
                patch.object(monitor, "host_memory", return_value=memory), \
                patch.object(monitor, "disk_usage", return_value=disk), \
                patch.object(monitor.os.path, "isabs", return_value=True):
            results = monitor.Monitor(args, fixture).collect()
        for output_format in (False, True):
            args.json = output_format
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = monitor.report(args, results)
            self.assertNotIn(SECRET, output.getvalue())
            if output_format:
                self.assertEqual(json.loads(output.getvalue())["exit_code"], code)
        return code, {row["check"]: row for row in results}

    def test_healthy_rule_without_ai(self):
        fixture = Fixture()
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 0)
        self.assertEqual(rows["container.ai-eta"]["message"], "optional AI absent")
        self.assertNotIn("ai.readiness", rows)
        self.assertEqual(rows["resources.postgres"]["metrics"]["memory_used_bytes"], 12*1024**2)
        self.assertGreaterEqual(rows["container.postgres"]["metrics"]["uptime_seconds"], 120)
        self.assertEqual(rows["postgres.query"]["status"], "ok")
        self.assertTrue(all(row["status"] == "ok" for row in rows.values()))
        self.assertFalse(any("/predict" in part for command in fixture.commands for part in command))

    def test_healthy_shadow(self):
        code, rows = self.snapshot(Fixture("shadow"), "shadow")
        self.assertEqual(code, 0)
        self.assertEqual(rows["ai.readiness"]["status"], "ok")

    def test_required_ai_missing_and_mode_mismatch(self):
        code, rows = self.snapshot(Fixture(), "shadow")
        self.assertEqual(code, 2)
        self.assertEqual(rows["container.ai-eta"]["status"], "failed")
        self.assertEqual(rows["core.mode"]["status"], "failed")

    def test_unexpected_ai_in_rule(self):
        fixture = Fixture("shadow")
        fixture.mode = "rule"
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 1)
        self.assertEqual(rows["container.ai-eta"]["status"], "warning")

    def test_degraded_thresholds_and_idle_gps(self):
        fixture = Fixture()
        fixture.stats["CPUPerc"] = "42%"
        fixture.aggregate["outbox"] = "5|2|1|20"
        fixture.queues[-1]["messages_ready"] = 1
        fixture.queues[0]["messages_unacknowledged"] = 5
        code, rows = self.snapshot(fixture, options=("--container-cpu-warn", "40", "--backlog-warn", "5",
                                                     "--age-warn", "20", "--cpu-warn", "10"))
        self.assertEqual(code, 1)
        for check in ("vm.cpu", "resources.postgres", "outbox", "queue.logistics.notifications.dlq", "queue.tracking.locations"):
            self.assertEqual(rows[check]["status"], "warning")
        self.assertEqual(rows["gps"]["status"], "ok")

    def test_unavailable_services_and_missing_consumers(self):
        fixture = Fixture("shadow")
        fixture.states["notification-runner"] = "exited none 0001-01-01T00:00:00Z 0"
        fixture.queues[0]["consumers"] = 0
        fixture.queues.pop(1)
        fixture.responses["http://ai-eta:8000/readyz"] = json.dumps({"code": 503, "body": SECRET})
        code, rows = self.snapshot(fixture, "shadow")
        self.assertEqual(code, 2)
        for check in ("container.notification-runner", "queue.tracking.locations", "queue.logistics.notifications", "ai.readiness"):
            self.assertEqual(rows[check]["status"], "failed")

    def test_malformed_responses_continue_other_checks(self):
        fixture = Fixture()
        fixture.responses["http://127.0.0.1:3000/health"] = json.dumps({"code": 200, "body": SECRET})
        fixture.responses["http://127.0.0.1:3000/health/db"] = json.dumps({"code": 200, "body": '{"status":"ok"}'})
        fixture.aggregate["outbox"] = SECRET
        fixture.stats["MemUsage"] = SECRET
        fixture.queues[0]["messages_ready"] = SECRET
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 3)
        for check in ("core.http", "core.db", "outbox", "resources.postgres", "queue.tracking.locations"):
            self.assertEqual(rows[check]["status"], "unknown")
        self.assertEqual(rows["notification"]["status"], "ok")

    def test_discovery_failure_does_not_report_containers_missing(self):
        fixture = Fixture()
        fixture.discovery_error = monitor.ProbeError("probe timed out")
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 3)
        self.assertEqual(rows["docker.discovery"]["status"], "unknown")
        self.assertNotIn("container.core-api", rows)
        self.assertEqual(rows["vm.disk"]["status"], "ok")

    def test_command_failure_and_timeout_suppress_payloads(self):
        self.assertEqual(monitor.run([sys.executable, "-B", "-c",
                                     f"import sys; print('ok'); print({SECRET!r}, file=sys.stderr)"], 3), "ok")
        with patch.object(monitor.subprocess, "Popen", side_effect=OSError(SECRET)):
            with self.assertRaisesRegex(monitor.ProbeError, "probe could not execute") as error:
                monitor.run(["docker", "exec", SECRET], 1)
            self.assertNotIn(SECRET, str(error.exception))
        for code, expected in ((1, "probe command failed"), (124, "probe timed out"), (137, "probe timed out")):
            with self.subTest(code=code):
                command = [sys.executable, "-B", "-c",
                           f"import sys; print({SECRET!r}); print({SECRET!r}, file=sys.stderr); sys.exit({code})"]
                with self.assertRaisesRegex(monitor.ProbeError, expected) as error:
                    monitor.run(command, 3)
                self.assertNotIn(SECRET, str(error.exception))
        start = time.monotonic()
        with self.assertRaisesRegex(monitor.ProbeError, "probe timed out") as error:
            monitor.run([sys.executable, "-B", "-c",
                         f"import time; print({SECRET!r}, flush=True); time.sleep(10)"], 0.5)
        self.assertLess(time.monotonic()-start, 4)
        self.assertNotIn(SECRET, str(error.exception))

    def test_timeout_does_not_hide_confirmed_failure(self):
        fixture = Fixture()
        fixture.responses["http://127.0.0.1:3000/health"] = monitor.ProbeError("probe timed out")
        fixture.states["outbox-publisher"] = "exited none 0001-01-01T00:00:00Z 0"
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 2)
        self.assertEqual(rows["core.http"]["status"], "unknown")
        self.assertEqual(rows["container.outbox-publisher"]["status"], "failed")

    def test_host_observation_calculations(self):
        with patch.object(monitor.Path, "read_text", side_effect=[
            "cpu 10 10 10 60 10 0 0 0 400 200\n",
            "cpu 30 10 20 120 20 0 0 0 800 400\n",
        ]), patch.object(monitor.time, "sleep"):
            self.assertEqual(monitor.host_cpu(), 30)
        with patch.object(monitor.Path, "read_text", return_value="MemTotal: 1000 kB\nMemAvailable: 250 kB\n"):
            self.assertEqual(monitor.host_memory(), dict(total_bytes=1024000, available_bytes=256000, used_percent=75))
        stat = type("Stat", (), dict(f_blocks=100, f_frsize=1024, f_bfree=30, f_bavail=20))()
        with patch.object(monitor.os, "statvfs", return_value=stat, create=True):
            self.assertEqual(monitor.disk_usage("/"), dict(total_bytes=102400, available_bytes=20480, used_percent=77.8))

    def test_starting_vs_unhealthy_container(self):
        fixture = Fixture()
        timestamp = (dt.datetime.now(dt.timezone.utc)-dt.timedelta(seconds=10)).isoformat()
        fixture.states["core-api"] = f"running starting {timestamp} 0"
        fixture.states["redis"] = f"running unhealthy {timestamp} 0"
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 2)
        self.assertEqual(rows["container.core-api"]["status"], "warning")
        self.assertEqual(rows["container.redis"]["status"], "failed")

    def test_partial_queue_failure_preserves_confirmed_failure(self):
        fixture = Fixture()
        fixture.queues[0]["consumers"] = 0
        fixture.queues[1]["messages_ready"] = SECRET
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 2)
        self.assertEqual(rows["queue.tracking.locations"]["status"], "failed")
        self.assertEqual(rows["queue.logistics.notifications"]["status"], "unknown")
        self.assertEqual(rows["queue.logistics.notifications.ready"]["status"], "ok")
        fixture.queues[0]["messages_ready"] = SECRET
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 2)
        self.assertEqual(rows["queue.tracking.locations"]["status"], "failed")
        self.assertEqual(rows["queue.tracking.locations"]["metrics"], {"consumers": 0})

    def test_unknown_queue_inventory_and_duplicate_preserve_other_rows(self):
        fixture = Fixture()
        fixture.queues[0]["consumers"] = 0
        fixture.queues.append(dict(fixture.queues[1]))
        fixture.queues[2] = {"messages_ready": 0}
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 2)
        self.assertEqual(rows["rabbitmq.queues"]["status"], "unknown")
        self.assertEqual(rows["queue.tracking.locations"]["status"], "failed")
        self.assertEqual(rows["queue.logistics.notifications"]["status"], "unknown")
        self.assertEqual(rows["queue.logistics.notifications.ready"]["status"], "unknown")

    def test_invalid_json_entire_response_does_not_abort_snapshot(self):
        for raw in (SECRET, "["*10000+"0"+"]"*10000, " "*(monitor.MAX_OUTPUT_BYTES+1), '[NaN]'):
            with self.subTest(length=len(raw)):
                fixture = Fixture()
                fixture.queue_response = raw
                code, rows = self.snapshot(fixture)
                self.assertEqual(code, 3)
                self.assertEqual(rows["rabbitmq.queues"]["status"], "unknown")
                self.assertEqual(rows["notification"]["status"], "ok")
        fixture = Fixture()
        fixture.responses["http://127.0.0.1:3000/health"] = json.dumps({"code": 200, "body": "["*1500+"0"+"]"*1500})
        code, rows = self.snapshot(fixture)
        self.assertEqual(code, 3)
        self.assertEqual(rows["core.http"]["status"], "unknown")
        self.assertEqual(rows["notification"]["status"], "ok")
        self.assertEqual(monitor.load_json(json.dumps({"text": '[{\"\\}]'}))["text"], '[{\"\\}]')

    def test_oversized_process_stdout_is_bounded(self):
        command = [sys.executable, "-B", "-c",
                   f"import sys,time; print({SECRET!r}); sys.stdout.write('x'*{monitor.MAX_OUTPUT_BYTES+1}); sys.stdout.flush(); time.sleep(10)"]
        start = time.monotonic()
        with self.assertRaisesRegex(monitor.ProbeError, "output exceeds size limit") as error:
            monitor.run(command, 4)
        self.assertLess(time.monotonic()-start, 4)
        self.assertNotIn(SECRET, str(error.exception))

    def test_deadlines_and_db_health_deferred_when_postgres_unavailable(self):
        fixture = Fixture()
        fixture.postgres_response = monitor.ProbeError("probe timed out")
        fixture.queue_response = monitor.ProbeError("probe timed out")
        code, rows = self.snapshot(fixture, options=("--timeout", "4"))
        self.assertEqual(code, 3)
        self.assertEqual(rows["postgres.query"]["status"], "unknown")
        self.assertEqual(rows["core.db"]["status"], "unknown")
        self.assertEqual(rows["rabbitmq.queues"]["status"], "unknown")
        self.assertEqual(rows["notification"]["status"], "ok")
        self.assertFalse(any("http://127.0.0.1:3000/health/db" in cmd for cmd in fixture.commands))
        for cmd in fixture.commands:
            if cmd[3] == "exec":
                self.assertEqual(cmd[5:9], ["timeout", "-s", "KILL", "3"])
        self.assertTrue(any(cmd[9] == "redis-cli" for cmd in fixture.commands if cmd[3] == "exec"))
        self.assertTrue(any(cmd[9] == "rabbitmq-diagnostics" for cmd in fixture.commands if cmd[3] == "exec"))
        self.assertTrue(any(cmd[9] == "rabbitmqctl" for cmd in fixture.commands if cmd[3] == "exec"))

    def test_unverified_shadow_origin_never_probes_ai(self):
        for response, expected in (("invalid-origin", 2), ("invalid", 2), (SECRET, 3), ("rule", 2)):
            with self.subTest(status=expected):
                fixture = Fixture("shadow")
                fixture.mode = response
                code, rows = self.snapshot(fixture, "shadow")
                self.assertEqual(code, expected)
                self.assertNotEqual(rows["core.mode"]["status"], "ok")
                self.assertEqual(rows["ai.readiness"]["status"], "unknown")
                self.assertFalse(any("http://ai-eta:8000/readyz" in cmd for cmd in fixture.commands))

    def test_notification_handoff_state_machine(self):
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE TABLE notification_handoffs(status TEXT,publish_attempts INTEGER,claim_token TEXT,lease_until TEXT)")
            cases = [
                ("PENDING", 0, None, None, (1, 0, 0)),
                ("PENDING", 1, "synthetic-claim", "9999-01-01 00:00:00", (1, 1, 0)),
                ("PENDING", 1, None, None, (1, 0, 1)),
                ("PENDING", 1, "synthetic-claim", "2000-01-01 00:00:00", (1, 0, 1)),
                ("PENDING", 2, "synthetic-claim", "9999-01-01 00:00:00", (1, 0, 1)),
                ("PENDING", 2, None, None, (1, 0, 1)),
                ("CONFIRMED", 2, None, None, (0, 0, 0)),
            ]
            for status, attempts, claim, lease, expected in cases:
                with self.subTest(status=status, attempts=attempts, lease=lease):
                    db.execute("DELETE FROM notification_handoffs")
                    db.execute("INSERT INTO notification_handoffs VALUES (?,?,?,?)", (status, attempts, claim, lease))
                    self.assertEqual(db.execute(monitor.AGGREGATES["notification_handoffs"][1]).fetchone(), expected)
        fixture = Fixture()
        fixture.aggregate["notification_handoffs"] = "1|1|0"
        code, rows = self.snapshot(fixture, options=("--retry-warn", "1"))
        self.assertEqual(code, 0)
        self.assertEqual(rows["notification_handoffs"]["metrics"]["initial_active"], 1)
        fixture.aggregate["notification_handoffs"] = "1|0|1"
        code, rows = self.snapshot(fixture, options=("--retry-warn", "1"))
        self.assertEqual(code, 1)

    def test_cli_errors_redacted_in_both_formats(self):
        for invalid in (["--mode", SECRET], ["--mode", "rule", "--timeout", SECRET],
                        ["--mode", "rule", "--"+SECRET], ["--mode", "rule", "--timeout", "3"],
                        ["--mode", "rule", "--timeout", "301"], ["--mode"], []):
            for options in ([], ["--json"]):
                with self.subTest(options=options, length=len(invalid)):
                    stdout, stderr = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                        with self.assertRaises(SystemExit) as error:
                            monitor.arguments(options+invalid)
                    self.assertEqual(error.exception.code, 2)
                    self.assertNotIn(SECRET, stdout.getvalue()+stderr.getvalue())
                    if options:
                        self.assertEqual(json.loads(stdout.getvalue())["exit_code"], 2)
                        self.assertEqual(stderr.getvalue(), "")
                    else:
                        self.assertIn("invalid command arguments", stderr.getvalue())
                        self.assertEqual(stdout.getvalue(), "")

    def test_all_status_combinations_in_both_formats(self):
        precedence = {"failed": 2, "unknown": 3, "warning": 1, "ok": 0}
        for size in range(1, 5):
            for states in itertools.combinations(precedence, size):
                expected = next(code for status, code in precedence.items() if status in states)
                for options in ([], ["--json"]):
                    args = monitor.arguments(["--mode", "rule", *options])
                    rows = [dict(check="synthetic", status=status, message="fixture", metrics={}) for status in states]
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        self.assertEqual(monitor.report(args, rows), expected)
                    if options:
                        self.assertEqual(json.loads(output.getvalue())["exit_code"], expected)

    @unittest.skipUnless(shutil.which("node"), "Node required for embedded HTTP and mode script checks")
    def test_embedded_node_probes(self):
        # Replace module imports in-process with isolated fixtures, without a
        # listening socket, external provider, or generated application build.
        mock_http = """
const EventEmitter = require('events');
const scenario = process.argv[3];
require('http').get = (url, callback) => {
  const req = new EventEmitter();
  if (scenario !== 'stall') setImmediate(() => {
    if (scenario === 'error') { req.emit('error', new Error('synthetic-private')); return; }
    const res = new EventEmitter();
    res.statusCode = scenario === '503' ? 503 : 200;
    res.setEncoding = () => {};
    callback(res);
    res.emit('data', scenario === 'oversize' ? 'x'.repeat(4097) : 'ok');
    res.emit('end');
  });
  return req;
};
"""
        for scenario, code in (("200", 0), ("503", 0), ("stall", 124), ("oversize", 1), ("error", 1)):
            with self.subTest(scenario=scenario):
                result = subprocess.run(["node", "-e", mock_http+monitor.HTTP, "http://127.0.0.1:1", "100", scenario],
                                        capture_output=True, text=True, timeout=4)
                self.assertEqual(result.returncode, code)
                self.assertNotIn("synthetic-private", result.stdout+result.stderr)
                if code == 0:
                    self.assertEqual(json.loads(result.stdout)["code"], int(scenario))
        mock_mode = """
const Module = require('module');
const original = Module._load;
Module._load = function (name, ...rest) {
  if (name !== './dist/ai-eta-config.js') return original.call(this, name, ...rest);
  return {readAiEtaConfig: () => JSON.parse(process.argv[1]), effectiveAiEtaMode: c => c.mode || 'rule'};
};
"""
        for origin, expected in (("http://ai-eta:8000", "shadow"), ("http://127.0.0.1:9876", "invalid-origin"), (SECRET, "invalid-origin")):
            result = subprocess.run(["node", "-e", mock_mode+monitor.MODE,
                                     json.dumps(dict(kind="enabled", mode="shadow", origin=origin))],
                                    capture_output=True, text=True, timeout=4, check=True)
            self.assertEqual(result.stdout.strip(), expected)
            self.assertNotIn(SECRET, result.stdout+result.stderr)


if __name__ == "__main__":
    unittest.main()
