import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";

const cli = resolve(__dirname, "../scripts/provision-account.ts");

function run(args: string[], input: string | Buffer = "") {
  const result = spawnSync(process.execPath, ["--import", "tsx", cli, ...args], {
    cwd: resolve(__dirname, ".."), input, encoding: "utf8", timeout: 10000,
  });
  assert.ifError(result.error);
  return result;
}

test("rejects password arguments without echoing their values", () => {
  const sentinel = "synthetic-private-input";
  const result = run(["set-password", "--email", "test@example.invalid", "--password", sentinel]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
  assert.equal((result.stdout + result.stderr).includes(sentinel), false);
});

test("bounds redirected input and rejects invalid UTF-8 without disclosing it", () => {
  const args = ["set-password", "--email", "test@example.invalid"];
  for (const [input, message] of [["x".repeat(513), /byte limit/], [Buffer.from([0xff]), /valid UTF-8/]] as const) {
    const result = run(args, input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});

test("reports invalid role and password safely without contacting the database", () => {
  const args = ["create", "--email", "test@example.invalid", "--full-name", "Test User", "--role"];
  const sentinel = "synthetic-private-input";
  const invalidRole = run([...args, "invalid"], sentinel);
  assert.equal(invalidRole.status, 1);
  assert.match(invalidRole.stderr, /Role must be/);
  assert.equal((invalidRole.stdout + invalidRole.stderr).includes(sentinel), false);

  const tooShort = run([...args, "CUSTOMER"], "short");
  assert.equal(tooShort.status, 1);
  assert.match(tooShort.stderr, /12 to 128/);
});
