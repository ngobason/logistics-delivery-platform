import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { provisionAccount } from "../src/account-provisioning";
import { verifyPassword } from "../src/password";
import { createCoreHarness } from "./helpers/core-integration";

test("operator provisioning uses the existing user and driver schema", async (t) => {
  const { db } = await createCoreHarness(t);
  const password = " test-only credential 🧪\n";

  await t.test("creates a Driver and rejects a case-insensitive duplicate", async () => {
    const input = { operation: "create", email: "  Driver@accounts.invalid  ", fullName: " Test Driver ", role: "DRIVER" } as const;
    await provisionAccount(db, input, password);
    const { rows: [driver] } = await db.query(`SELECT u.email, u.full_name, u.role, u.id, u.password_hash,
      d.id AS driver_id, d.user_id, d.availability_status
      FROM users u JOIN drivers d ON d.user_id = u.id WHERE u.email = $1`, ["Driver@accounts.invalid"]);
    assert.equal(driver.full_name, "Test Driver");
    assert.equal(driver.role, "DRIVER");
    assert.equal(driver.user_id, driver.id);
    assert.notEqual(driver.driver_id, driver.id);
    assert.equal(driver.availability_status, "OFFLINE");
    assert.equal(await verifyPassword(password, driver.password_hash), true);
    await assert.rejects(provisionAccount(db, { ...input, email: "driver@accounts.invalid" }, password), /already exists/);
  });

  await t.test("sets and explicitly replaces credentials without changing account data or its profile", async () => {
    const { rows: [user] } = await db.query(`INSERT INTO users (email, full_name, role, is_active, phone)
      VALUES ('Inactive@accounts.invalid', 'Existing Driver', 'DRIVER', FALSE, '0000000000') RETURNING id`);
    await db.query("INSERT INTO drivers (user_id, availability_status) VALUES ($1, 'BUSY')", [user.id]);
    const read = async () => (await db.query(`SELECT u.id, u.email, u.full_name, u.role, u.is_active,
      u.phone, u.created_at, d.id AS driver_id, d.availability_status, u.password_hash
      FROM users u JOIN drivers d ON d.user_id = u.id WHERE u.id = $1`, [user.id])).rows[0];
    const before = await read();
    const input = { email: "  inactive@ACCOUNTS.invalid  " };
    await assert.rejects(provisionAccount(db, { ...input, operation: "replace-password" }, password), /No credentials/);
    await provisionAccount(db, { ...input, operation: "set-password" }, password);
    const firstHash = (await read()).password_hash;
    assert.equal(await verifyPassword(password, firstHash), true);
    const replacement = "different test credential";
    await assert.rejects(provisionAccount(db, { ...input, operation: "set-password" }, replacement), /already exist/);
    assert.equal((await read()).password_hash, firstHash);
    await provisionAccount(db, { ...input, operation: "replace-password" }, replacement);
    const { password_hash: newHash, ...after } = await read();
    const { password_hash: originalHash, ...originalAccount } = before;
    assert.equal(originalHash, null);
    assert.deepEqual(after, originalAccount);
    assert.equal(await verifyPassword(password, newHash), false);
    assert.equal(await verifyPassword(replacement, newHash), true);
  });

  await t.test("rejects a padded legacy row alone or alongside a normalized match", async () => {
    const email = "legacy@accounts.invalid";
    await db.query("INSERT INTO users (email, full_name, role) VALUES ($1, 'Legacy', 'CUSTOMER')", [`\t${email}\u00a0`]);
    await assert.rejects(provisionAccount(db, { operation: "set-password", email }, password), /legacy whitespace/);
    await assert.rejects(provisionAccount(db, { operation: "create", email, fullName: "Duplicate", role: "CUSTOMER" }, password), /legacy whitespace/);
    await db.query("INSERT INTO users (email, full_name, role) VALUES ($1, 'Canonical', 'CUSTOMER')", [email]);
    await assert.rejects(provisionAccount(db, { operation: "set-password", email }, password), /conflicting accounts/);
    const { rowCount } = await db.query("SELECT id FROM users WHERE email IN ($1, $2) AND password_hash IS NOT NULL", [email, `\t${email}\u00a0`]);
    assert.equal(rowCount, 0);
  });

  await t.test("rolls back the user when creating the Driver profile fails", async () => {
    // Inject a real database write failure in the disposable fixture only.
    await db.query(`CREATE FUNCTION reject_driver_fixture() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'Synthetic profile failure'; END $$;
      CREATE TRIGGER reject_driver_fixture BEFORE INSERT ON drivers
      FOR EACH ROW EXECUTE FUNCTION reject_driver_fixture()`);
    const input = { operation: "create", email: "rollback@accounts.invalid", fullName: "Rollback Driver", role: "DRIVER" } as const;
    const { host, port, user, password: dbPassword, database } = db.options;
    assert.equal(host, "127.0.0.1");
    assert.ok(database && /^logistics_core_test_[a-f0-9]{32}$/.test(database));
    assert.ok(port && user && typeof dbPassword === "string" && dbPassword.length > 0);
    const runCli = () => spawnSync(process.execPath, ["--import", "tsx",
      resolve(__dirname, "../scripts/provision-account.ts"), "create", "--email", input.email,
      "--full-name", input.fullName, "--role", input.role], {
      cwd: resolve(__dirname, ".."), input: password, encoding: "utf8", timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        NODE_ENV: "test",
        DB_HOST: host,
        DB_PORT: String(port),
        POSTGRES_USER: user,
        POSTGRES_PASSWORD: dbPassword,
        POSTGRES_DB: database,
        DOTENV_OVERRIDE: "false",
        PGSSLMODE: "disable",
        PGSSLNEGOTIATION: "postgres",
        PGOPTIONS: "",
      },
    });
    try {
      const failed = runCli();
      assert.ifError(failed.error);
      assert.equal(failed.status, 1);
      assert.equal(failed.stderr.trim(), "Account operation failed.");
      assert.equal(failed.stdout.includes(password), false);
      assert.equal(failed.stdout.includes("$argon2id$"), false);
      assert.equal((await db.query("SELECT id FROM users WHERE email = $1", [input.email])).rowCount, 0);
    } finally {
      await db.query("DROP TRIGGER reject_driver_fixture ON drivers; DROP FUNCTION reject_driver_fixture()");
    }
    const restored = runCli();
    assert.ifError(restored.error);
    assert.equal(restored.status, 0);
    const { rows } = await db.query("SELECT u.password_hash FROM users u JOIN drivers d ON d.user_id = u.id WHERE u.email = $1", [input.email]);
    assert.equal(rows.length, 1);
    assert.equal(await verifyPassword(password, rows[0].password_hash), true);
  });
});
