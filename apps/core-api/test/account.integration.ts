import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccountRouter } from "../src/account";
import { createLoginRouter } from "../src/login";
import { provisionAccount } from "../src/account-provisioning";
import { verifyPassword } from "../src/password";
import { createCoreHarness } from "./helpers/core-integration";
import { serveLogin } from "./helpers/login-http";

test("self-service profile and password persist in disposable PostgreSQL and interoperate with login", async (t) => {
  const h = await createCoreHarness(t);
  const accountApi = await serveLogin(
    t,
    createAccountRouter({
      db: h.db,
      readSecret: h.readSecret,
      admitPassword: async () => 0,
    }),
  );
  const login = await serveLogin(
    t,
    createLoginRouter({
      db: h.db,
      readSecret: h.readSecret,
      admit: async () => 0,
    }),
  );
  const request = async (
    token: string,
    method = "GET",
    body?: unknown,
    suffix = "",
  ) => {
    const response = await fetch(
      `${accountApi.base}/api/v1/users/me${suffix}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  };
  const actors = await Promise.all(
    ["CUSTOMER", "DISPATCHER", "DRIVER", "ADMIN"].map((role) =>
      h.actor(role as "CUSTOMER" | "DISPATCHER" | "DRIVER" | "ADMIN"),
    ),
  );
  for (const actor of actors) {
    assert.equal((await request(actor.token)).body.id, actor.id);
    const result = await request(actor.token, "PATCH", {
      fullName: ` Tên ${actor.role} `,
      phone: " 0900000000 ",
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.fullName, `Tên ${actor.role}`);
    assert.equal(result.body.role, actor.role);
    assert.equal(
      (
        await request(actor.token, "PATCH", {
          id: actors[0].id,
          fullName: "Must not write",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await request(actor.token, "PATCH", {
          email: "different@example.invalid",
        })
      ).status,
      400,
    );
  }
  assert.equal(
    (await request(actors[0].token, "PATCH", { phone: " " })).body.phone,
    null,
  );
  const before = await h.db.query(
    "SELECT id, email, role, full_name FROM users ORDER BY id",
  );
  assert.ok(before.rows.every((row) => row.full_name.startsWith("Tên ")));
  const original = "  Fixture current password 🧪  ";
  const replacement = "  Fixture new password 🧪  ";
  await provisionAccount(
    h.db,
    { operation: "set-password", email: `${actors[0].id}@core.test.invalid` },
    original,
  );
  const changed = await request(
    actors[0].token,
    "PATCH",
    { currentPassword: original, newPassword: replacement },
    "/password",
  );
  assert.equal(changed.status, 204);
  assert.equal(changed.body, null);
  assert.equal(
    (
      await login.post({
        email: `${actors[0].id}@core.test.invalid`,
        password: original,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await login.post({
        email: `${actors[0].id}@core.test.invalid`,
        password: replacement,
      })
    ).status,
    200,
  );
  const wrong = await request(
    actors[0].token,
    "PATCH",
    { currentPassword: original, newPassword: "Another fixture password" },
    "/password",
  );
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "CURRENT_PASSWORD_INVALID");
  assert.equal(
    (
      await login.post({
        email: `${actors[0].id}@core.test.invalid`,
        password: replacement,
      })
    ).status,
    200,
  );
  // Existing Bearer sessions retain their established expiry policy after password change.
  assert.equal((await request(actors[0].token)).status, 200);
  let verified = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const raceApi = await serveLogin(
    t,
    createAccountRouter({
      db: h.db,
      readSecret: h.readSecret,
      admitPassword: async () => 0,
      verify: async (value, encoded) => {
        const matched = await verifyPassword(value, encoded);
        if (++verified === 2) release();
        await barrier;
        return matched;
      },
    }),
  );
  const nextPassword = "Concurrent replacement fixture password";
  const races = await Promise.all(
    [1, 2].map(() =>
      fetch(`${raceApi.base}/api/v1/users/me/password`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${actors[0].token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          currentPassword: replacement,
          newPassword: nextPassword,
        }),
        signal: AbortSignal.timeout(10000),
      }),
    ),
  );
  assert.deepEqual(races.map((response) => response.status).sort(), [204, 409]);
  await Promise.all(races.map((response) => response.body?.cancel()));
  assert.equal(
    (
      await login.post({
        email: `${actors[0].id}@core.test.invalid`,
        password: nextPassword,
      })
    ).status,
    200,
  );
  await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [
    actors[0].id,
  ]);
  assert.equal((await request(actors[0].token)).status, 401);
  assert.equal(
    (await request(actors[0].token, "PATCH", { fullName: "Must not write" }))
      .status,
    401,
  );
  assert.equal(
    (
      await request(
        actors[0].token,
        "PATCH",
        { currentPassword: replacement, newPassword: original },
        "/password",
      )
    ).status,
    401,
  );
});
