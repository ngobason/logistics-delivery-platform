import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";
import { createAccountRouter } from "../src/account";
import { serveLogin } from "./helpers/login-http";

const secret = "synthetic-account-signing-fixture-only";
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const stored = {
  id,
  full_name: "Fixture User",
  email: "fixture@example.invalid",
  phone: null,
  role: "CUSTOMER",
  password_hash: "synthetic-stored-hash",
};
const password = {
  currentPassword: " current fixture password ",
  newPassword: " new fixture password 🧪 ",
};
const token = (sub = id, role = "CUSTOMER") =>
  jwt.sign({ role }, secret, {
    subject: sub,
    expiresIn: 600,
    algorithm: "HS256",
  });
type Query = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: Record<string, unknown>[] }>;
async function api(
  t: TestContext,
  query: Query,
  options: Partial<Parameters<typeof createAccountRouter>[0]> = {},
) {
  const server = await serveLogin(
    t,
    createAccountRouter({
      db: { query: query as Pool["query"] },
      readSecret: () => secret,
      admitPassword: async () => 0,
      ...options,
    }),
  );
  return async (
    method = "GET",
    body?: unknown,
    auth: string | null = token(),
    suffix = "",
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${server.base}/api/v1/users/me${suffix}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        ...headers,
      },
      body:
        body === undefined
          ? undefined
          : typeof body === "string"
            ? body
            : JSON.stringify(body),
    });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
      headers: response.headers,
    };
  };
}

test("all four roles read and update only the JWT subject, with a public field allowlist", async (t) => {
  for (const role of ["CUSTOMER", "DISPATCHER", "DRIVER", "ADMIN"]) {
    const request = await api(t, async (sql, params) => {
      assert.equal(params?.[0], id);
      return {
        rows: [
          {
            ...stored,
            role,
            ...(sql.startsWith("UPDATE")
              ? { full_name: params?.[2], phone: params?.[4] }
              : {}),
          },
        ],
      };
    });
    const read = await request("GET", undefined, token(id, "ADMIN"));
    assert.equal(read.status, 200);
    assert.deepEqual(
      Object.keys(read.body).sort(),
      ["id", "fullName", "email", "phone", "role"].sort(),
    );
    assert.equal(read.body.role, role);
    const update = await request("PATCH", {
      fullName: "  Tên thử nghiệm  ",
      phone: " 0900000000 ",
    });
    assert.equal(update.status, 200);
    assert.equal(update.body.fullName, "Tên thử nghiệm");
    assert.equal(update.body.phone, "0900000000");
  }
});
test("rejects missing, expired, bad-subject and wrong-algorithm authentication before accessing DB", async (t) => {
  const request = await api(t, async () => {
    assert.fail("Unauthorized request accessed database");
  });
  for (const auth of [
    null,
    "invalid",
    token("not-a-uuid"),
    jwt.sign({}, secret, { subject: id, expiresIn: -1 }),
    jwt.sign({}, secret, { subject: id, algorithm: "HS384" }),
  ])
    assert.equal((await request("GET", undefined, auth)).status, 401);
  const inactive = await api(t, async () => ({ rows: [] }));
  assert.equal((await inactive()).status, 401);
  const invalidRole = await api(t, async () => ({
    rows: [{ ...stored, role: "OTHER" }],
  }));
  assert.equal((await invalidRole()).status, 403);
});
test("strict input validation rejects protected fields, bad names, phone and oversized JSON", async (t) => {
  const request = await api(t, async () => {
    assert.fail("Invalid profile reached write query");
  });
  for (const body of [
    {},
    { fullName: "" },
    { fullName: "  " },
    { fullName: "x".repeat(151) },
    { phone: "x".repeat(21) },
    { fullName: "a\0b" },
    { id: other },
    { fullName: "Fixture", role: "ADMIN" },
    { email: "other@example.invalid" },
    "{",
  ])
    assert.equal((await request("PATCH", body)).status, 400);
  assert.equal(
    (await request("PATCH", { fullName: "x".repeat(9000) })).status,
    413,
  );
  for (const body of [
    { ...password, newPassword: "short" },
    { ...password, currentPassword: "" },
    { ...password, id: other },
  ])
    assert.equal(
      (await request("PATCH", body, token(), "/password")).status,
      400,
    );
});
test("password change preserves exact input, compares the verified hash and never returns credentials", async (t) => {
  let writes = 0;
  const request = await api(
    t,
    async (sql, params) => {
      assert.equal(params?.[0], id);
      if (sql.startsWith("UPDATE")) {
        writes++;
        assert.equal(params?.[1], "synthetic-new-hash");
        assert.equal(params?.[2], stored.password_hash);
        return { rows: [{ id }] };
      }
      return { rows: [stored] };
    },
    {
      verify: async (value, encoded) => {
        assert.equal(value, password.currentPassword);
        assert.equal(encoded, stored.password_hash);
        return true;
      },
      hash: async (value) => {
        assert.equal(value, password.newPassword);
        return "synthetic-new-hash";
      },
    },
  );
  const response = await request("PATCH", password, token(), "/password");
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
  assert.equal(writes, 1);
});
test("incorrect current password keeps the session and never writes or hashes a replacement", async (t) => {
  const request = await api(
    t,
    async (sql) => {
      assert.ok(sql.startsWith("SELECT"));
      return { rows: [stored] };
    },
    {
      verify: async () => false,
      hash: async () => {
        assert.fail("Must not hash replacement");
      },
    },
  );
  const result = await request("PATCH", password, token(), "/password");
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "CURRENT_PASSWORD_INVALID");
});
test("rate limiting and dependency failures fail closed without leaking internal details", async (t) => {
  const limited = await api(t, async () => ({ rows: [stored] }), {
    admitPassword: async (actor) => {
      assert.equal(actor, id);
      return 42;
    },
    verify: async () => {
      assert.fail("Rate-limited request hashed");
    },
  });
  const result = await limited("PATCH", password, token(), "/password");
  assert.equal(result.status, 429);
  assert.equal(result.headers.get("retry-after"), "42");
  for (const options of [
    {
      db: {
        query: (async () => {
          throw Error("private DB detail");
        }) as Pool["query"],
      },
    },
    {
      admitPassword: async () => {
        throw Error("private Redis detail");
      },
    },
    {
      verify: async () => {
        throw Error("private native detail");
      },
    },
  ]) {
    const request = await api(t, async () => ({ rows: [stored] }), options);
    const response = await request("PATCH", password, token(), "/password");
    assert.equal(response.status, 503);
    assert.equal(JSON.stringify(response.body).includes("private"), false);
  }
});
test("password compare-and-swap reports concurrent change or deactivation", async (t) => {
  for (const deactivated of [false, true]) {
    let reads = 0;
    const request = await api(
      t,
      async (sql) => ({
        rows: sql.startsWith("UPDATE")
          ? []
          : ++reads > 1 && deactivated
            ? []
            : [stored],
      }),
      { verify: async () => true, hash: async () => "synthetic-new-hash" },
    );
    const result = await request("PATCH", password, token(), "/password");
    assert.equal(result.status, deactivated ? 401 : 409);
  }
});
test("password concurrency budget releases its slot after verification fails", async (t) => {
  let release!: (value: boolean) => void;
  let started!: () => void;
  const held = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls = 0;
  const request = await api(t, async () => ({ rows: [stored] }), {
    concurrency: "1",
    verify: async () => {
      if (++calls === 1) {
        started();
        return held;
      }
      return false;
    },
  });
  const first = request("PATCH", password, token(), "/password");
  try {
    await begun;
    assert.equal(
      (await request("PATCH", password, token(), "/password")).status,
      503,
    );
  } finally {
    release(false);
  }
  assert.equal((await first).status, 400);
  assert.equal(
    (await request("PATCH", password, token(), "/password")).status,
    400,
  );
});
