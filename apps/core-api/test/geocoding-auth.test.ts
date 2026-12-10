import assert from "node:assert/strict";
import test from "node:test";
import jwt from "jsonwebtoken";
import { authenticateGeocodingActor, createGeocodingAuthResources } from "../src/geocoding-auth";

const userId = "5dac8a78-a8e4-4ef6-ac39-978a8f0d7b9d";
const secret = "geocoding-unit-test-signing-key";
const actorRows = { rows: [{ role: "CUSTOMER" }] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function requestContext() {
  const controller = new AbortController();
  let now = 0;
  return {
    signal: controller.signal,
    deadlineAt: 5000,
    checkpoint() {
      if (now >= 5000) controller.abort("timeout");
      controller.signal.throwIfAborted();
    },
    advanceToDeadline() { now = 5000; },
    disconnect() { controller.abort("disconnect"); },
  };
}

function mockClient(query = async (_sql: string, _params: string[]) => actorRows) {
  const releases: (true | undefined)[] = [];
  return {
    query,
    releases,
    release(discard?: true) { releases.push(discard); },
  };
}

test("uses the dedicated limits, rejects a fifth lookup before checkout, and reuses a released slot", async () => {
  const checkouts = Array.from({ length: 5 }, () => deferred<ReturnType<typeof mockClient>>());
  let calls = 0;
  const resources = createGeocodingAuthResources(limits => {
    assert.deepEqual(limits, { max: 4, connectionTimeoutMillis: 500, statement_timeout: 1000, query_timeout: 1500 });
    return { connect: () => checkouts[calls++].promise, async end() {} };
  });

  const lookups = Array.from({ length: 4 }, () => resources.lookupActor(userId, requestContext()));
  await assert.rejects(resources.lookupActor(userId, requestContext()), { status: 503, code: "DATABASE_UNAVAILABLE" });
  assert.equal(calls, 4);
  const client = mockClient();
  checkouts[0].resolve(client);
  await lookups[0];
  assert.deepEqual(client.releases, [undefined]);

  const reused = resources.lookupActor(userId, requestContext());
  for (const checkout of checkouts.slice(1)) checkout.resolve(mockClient());
  await Promise.all([...lookups.slice(1), reused]);
  assert.equal(calls, 5);
  await resources.close();
});

test("validates JWTs before checkout and gets identity and role from the active account query", async () => {
  let calls = 0;
  let active = true;
  const client = mockClient(async (sql, parameters) => {
    assert.equal(sql, "SELECT role FROM users WHERE id = $1 AND is_active = TRUE");
    assert.deepEqual(parameters, [userId]);
    return active ? actorRows : { rows: [] };
  });
  const resources = createGeocodingAuthResources(() => ({
    async connect() { calls++; return client; },
    async end() {},
  }));
  const authenticate = (token?: string) => authenticateGeocodingActor(
    token ? "Bearer " + token : undefined, resources.lookupActor, requestContext(), () => secret
  );

  for (const token of [
    undefined, "malformed",
    jwt.sign({}, secret, { subject: userId, expiresIn: -1 }),
    jwt.sign({}, secret, { subject: userId, algorithm: "HS384" }),
    jwt.sign({}, secret, { subject: "bad-subject" }),
  ]) {
    await assert.rejects(authenticate(token), { status: 401, code: "UNAUTHORIZED" });
  }
  await assert.rejects(authenticateGeocodingActor(undefined, resources.lookupActor, requestContext(), () => undefined),
    { status: 500, code: "SERVER_CONFIG_ERROR" });
  assert.equal(calls, 0);

  const token = jwt.sign({ role: "ADMIN" }, secret, { subject: userId });
  assert.deepEqual(await authenticate(token), { id: userId, role: "CUSTOMER" });
  active = false;
  await assert.rejects(authenticate(token), { status: 401, code: "UNAUTHORIZED" });
  assert.equal(calls, 2);
  assert.deepEqual(client.releases, [undefined, undefined]);
  await resources.close();
});

test("maps checkout failures to a sanitized 503 and releases admission", async () => {
  const client = mockClient();
  let calls = 0;
  const resources = createGeocodingAuthResources(() => ({
    async connect() {
      if (++calls <= 4) throw new Error("synthetic checkout timeout or connection failure");
      return client;
    },
    async end() {},
  }));
  const checks = Array.from({ length: 4 }, () => resources.lookupActor(userId, requestContext()));
  await Promise.all(checks.map(check => assert.rejects(check, {
    status: 503, code: "DATABASE_UNAVAILABLE", message: "Database unavailable",
  })));
  assert.deepEqual(await resources.lookupActor(userId, requestContext()), { role: "CUSTOMER" });
  assert.deepEqual(client.releases, [undefined]);
  await resources.close();
});

test("holds aborted checkout slots, releases a late client once and observes a late failure", async () => {
  const checkouts = Array.from({ length: 4 }, () => deferred<ReturnType<typeof mockClient>>());
  let calls = 0;
  const resources = createGeocodingAuthResources(() => ({
    connect: () => checkouts[calls++].promise,
    async end() {},
  }));
  const contexts = checkouts.map(requestContext);
  const lookups = contexts.map(context => resources.lookupActor(userId, context));
  const rejected = Promise.all([
    assert.rejects(lookups[0], reason => reason === "disconnect"),
    assert.rejects(lookups[1], reason => reason === "disconnect"),
    assert.rejects(lookups[2], reason => reason === "timeout"),
  ]);
  await Promise.resolve(); // let all admitted lookups enter checkout
  contexts[0].disconnect();
  contexts[1].disconnect();
  contexts[2].advanceToDeadline();
  await assert.rejects(resources.lookupActor(userId, requestContext()), { code: "DATABASE_UNAVAILABLE" });
  assert.equal(calls, 4);

  const late = mockClient(async () => assert.fail("an aborted or expired checkout must not query"));
  const expired = mockClient(async () => assert.fail("late checkout must not start a query"));
  checkouts[0].resolve(late);
  checkouts[1].reject(new Error("synthetic late checkout failure"));
  checkouts[2].resolve(expired);
  checkouts[3].resolve(mockClient());
  await Promise.all([rejected, lookups[3]]);
  assert.deepEqual(late.releases, [undefined]);
  assert.deepEqual(expired.releases, [undefined]);
  await resources.close();
});

test("classifies statement and client timeouts and discards connections after query errors", async () => {
  const errors = [
    Object.assign(new Error("synthetic statement timeout"), { code: "57014" }),
    new Error("Query read timeout"),
    new Error("synthetic unexpected query error"),
  ];
  const clients = errors.map(error => mockClient(async () => { throw error; }));
  const healthy = mockClient();
  let calls = 0;
  const resources = createGeocodingAuthResources(() => ({
    async connect() { return clients[calls++] ?? healthy; },
    async end() {},
  }));

  for (const index of errors.keys()) {
    const expectedCode = index < 2 ? "DATABASE_UNAVAILABLE" : "INTERNAL_ERROR";
    await assert.rejects(resources.lookupActor(userId, requestContext()), {
      status: index < 2 ? 503 : 500, code: expectedCode,
    });
    assert.deepEqual(clients[index].releases, [true]);
  }
  assert.deepEqual(await resources.lookupActor(userId, requestContext()), { role: "CUSTOMER" });
  assert.deepEqual(await resources.lookupActor(userId, requestContext()), { role: "CUSTOMER" });
  assert.deepEqual(healthy.releases, [undefined, undefined]);
  await resources.close();
});

test("abort races query completion, discards once and holds admission until disposal settles", async () => {
  const query = deferred<typeof actorRows>();
  const started = deferred<void>();
  const disposing = deferred<void>();
  const disposed = deferred<void>();
  const releases: (true | undefined)[] = [];
  const stalled = Array.from({ length: 3 }, () => deferred<ReturnType<typeof mockClient>>());
  let calls = 0;
  const healthy = mockClient();
  const resources = createGeocodingAuthResources(() => ({
    async connect() {
      if (++calls === 1) {
        return {
          query() { started.resolve(); return query.promise; },
          release(discard) { releases.push(discard); disposing.resolve(); return disposed.promise; },
        };
      }
      return calls <= 4 ? stalled[calls - 2].promise : healthy;
    },
    async end() {},
  }));

  const context = requestContext();
  const lookup = resources.lookupActor(userId, context);
  const rejected = assert.rejects(lookup, reason => reason === "timeout");
  const otherLookups = Array.from({ length: 3 }, () => resources.lookupActor(userId, requestContext()));
  await started.promise;
  context.advanceToDeadline();
  assert.throws(() => context.checkpoint(), reason => reason === "timeout");
  query.resolve(actorRows);
  await disposing.promise;
  assert.deepEqual(releases, [true]);
  await assert.rejects(resources.lookupActor(userId, requestContext()), { code: "DATABASE_UNAVAILABLE" });
  assert.equal(calls, 4);

  disposed.resolve();
  await rejected;
  assert.deepEqual(await resources.lookupActor(userId, requestContext()), { role: "CUSTOMER" });
  assert.deepEqual(releases, [true]);
  for (const checkout of stalled) checkout.resolve(mockClient());
  await Promise.all(otherLookups);
  await resources.close();
});

test("shutdown rejects new work, discards an active query and closes the pool exactly once", async () => {
  const query = deferred<typeof actorRows>();
  const started = deferred<void>();
  const disposed = deferred<void>();
  let checkouts = 0;
  let ends = 0;
  const releases: (true | undefined)[] = [];
  const resources = createGeocodingAuthResources(() => ({
    async connect() {
      checkouts++;
      return {
        query() { started.resolve(); return query.promise; },
        release(discard) { releases.push(discard); return disposed.promise; },
      };
    },
    async end() { ends++; },
  }));

  const lookup = resources.lookupActor(userId, requestContext());
  const rejected = assert.rejects(lookup, { code: "DATABASE_UNAVAILABLE" });
  await started.promise;
  const closing = resources.close();
  assert.equal(resources.close(), closing);
  await assert.rejects(resources.lookupActor(userId, requestContext()), { code: "DATABASE_UNAVAILABLE" });
  assert.equal(checkouts, 1);
  assert.deepEqual(releases, [true]);
  assert.equal(ends, 0);

  query.reject(new Error("synthetic socket close"));
  disposed.resolve();
  await Promise.all([closing, rejected]);
  assert.equal(resources.close(), closing);
  assert.equal(ends, 1);
});
