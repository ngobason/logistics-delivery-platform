import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { get } from "node:http";
import test from "node:test";
import { inspect } from "node:util";
import jwt from "jsonwebtoken";
import { createCoreHarness, type Actor, type ApiResponse } from "./helpers/core-integration";

type HistoryEvent = {
  eventId: string;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  occurredAt: string;
  reason: string | null;
};

type HistoryPage = {
  shipmentId: string;
  events: HistoryEvent[];
  total: number;
  limit: number;
  offset: number;
};

type EventRow = {
  event_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  occurred_at: Date;
  payload: { reason?: string | null };
};

const ownerId = "abcdef01-abcd-4abc-8abc-abcdef012345";
const assignedDriverId = "abcdef02-abcd-4abc-8abc-abcdef012345";
const missingId = "abcdef03-abcd-4abc-8abc-abcdef012345";
const reason = "Synthetic recipient unavailable";
const path = (id: string) => `/api/v1/shipments/${id}/history`;

function expectHistoryError(response: ApiResponse<unknown>, status: number, code: string, message: string) {
  assert.equal(response.status, status);
  assert.deepEqual(response.body, { code, message });
}

function rawGet(base: string, requestTarget: string, actor?: Actor) {
  return new Promise<{ status: number | undefined; contentType: string; body: string }>((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const request = get({
      hostname, port, path: requestTarget,
      headers: actor ? { Authorization: `Bearer ${actor.token}` } : undefined,
    }, response => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.once("error", reject);
      response.once("end", () => resolve({
        status: response.statusCode,
        contentType: response.headers["content-type"] ?? "",
        body,
      }));
    });
    request.once("error", reject);
    request.setTimeout(10_000, () => request.destroy(new Error("Raw History HTTP request timed out")));
  });
}

test("UC06 Delivery History HTTP/DB integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t, { productionApp: true });
  const owner = await h.actor("CUSTOMER", true, ownerId);
  const otherCustomer = await h.actor("CUSTOMER");
  const assignedDriver = await h.driver("AVAILABLE", assignedDriverId);
  const otherDriver = await h.driver();
  const dispatcher = await h.actor("DISPATCHER");
  const admin = await h.actor("ADMIN");
  const inTransit = await h.inTransit(owner, assignedDriver, dispatcher);
  const failed = await h.request("PATCH", `/api/v1/shipments/${inTransit.id}/status`, assignedDriver,
    { newStatus: "FAILED_DELIVERY", expectedVersion: inTransit.version, reason: `  ${reason}  ` });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.currentStatus, "FAILED_DELIVERY");
  const s1 = failed.body.id;
  const s2 = (await h.assign(await h.createShipment(otherCustomer), otherDriver, dispatcher)).id;
  const unassigned = (await h.createShipment(owner)).id;

  const read = (actor: Actor | string | null, id = s1, query = "") =>
    h.request<HistoryPage>("GET", path(id) + query, actor, undefined, null);

  async function committedEvents(id: string) {
    const { rows } = await h.db.query<EventRow>(
      `SELECT event_id, event_type, from_status, to_status, occurred_at, payload
       FROM shipment_events WHERE shipment_id = $1 ORDER BY occurred_at, event_id`, [id]);
    return rows;
  }

  // A shipment with no history is an edge case that cannot come from a successful POST.
  async function shipmentWithoutEvents() {
    const { rows } = await h.db.query<{ id: string }>(
      `INSERT INTO shipments (tracking_code, customer_id, recipient_name, recipient_phone,
                              pickup_address, dropoff_address, pickup_geom, dropoff_geom, weight_kg)
       SELECT $1, customer_id, recipient_name, recipient_phone,
              pickup_address, dropoff_address, pickup_geom, dropoff_geom, weight_kg
       FROM shipments WHERE id = $2 RETURNING id`, [randomUUID().slice(0, 24), unassigned]);
    assert.equal(rows.length, 1);
    return rows[0].id;
  }

  const eventIds = (await committedEvents(s1)).map(row => row.event_id);
  assert.equal(eventIds.length, 5);

  await t.test("DH-AC-01 / TC-UC06-01: four authorized roles and JWT without exp", async () => {
    const noExpiry = jwt.sign({}, h.readSecret(), { subject: owner.id, algorithm: "HS256" });
    for (const actor of [owner, assignedDriver, dispatcher, admin, noExpiry]) {
      const result = await read(actor);
      assert.equal(result.status, 200);
      assert.equal(result.body.shipmentId, s1);
      assert.deepEqual(result.body.events.map(event => event.eventId), eventIds);
    }
    const other = await read(dispatcher, s2);
    assert.equal(other.status, 200);
    assert.equal(other.body.shipmentId, s2);
    assert.deepEqual(other.body.events.map(event => event.eventId),
      (await committedEvents(s2)).map(row => row.event_id));
  });

  for (const actor of [owner, assignedDriver]) {
    const subjects = [
      ["uppercase", actor.id.toUpperCase()],
      ["mixed-case", actor.id.slice(0, 6).toUpperCase() + actor.id.slice(6)],
    ];
    for (const [label, subject] of subjects) {
      await t.test(`DH-AC-01 / TC-UC06-01 / DH-F02: ${actor.role} with ${label} UUID subject`, async () => {
        const result = await read(h.sign(subject));
        assert.equal(result.status, 200);
        assert.equal(result.body.shipmentId, s1);
        assert.deepEqual(result.body.events.map(event => event.eventId), eventIds);
      });
    }
  }

  await t.test("DH-AC-02 / DH-TC-AUTH-01: authentication and active database account", async () => {
    expectHistoryError(await read(null), 401, "UNAUTHORIZED", "Bearer token required");
    const invalidTokens = [
      "malformed-token",
      h.sign(owner.id, {}, 600, "synthetic-wrong-key"),
      jwt.sign({}, h.readSecret(), { subject: owner.id, algorithm: "HS384" }),
      h.sign(owner.id, {}, -60),
      h.sign("not-a-uuid"),
      jwt.sign({}, h.readSecret(), { algorithm: "HS256" }),
    ];
    for (const token of invalidTokens) {
      expectHistoryError(await read(token), 401, "UNAUTHORIZED", "Invalid or expired token");
    }
    const inactive = await h.actor("CUSTOMER", false);
    for (const token of [inactive.token, h.sign(missingId)]) {
      expectHistoryError(await read(token), 401, "UNAUTHORIZED", "User inactive or not found");
    }
  });

  await t.test("DH-AC-03 / TC-UC06-04: shipment scope and database role override JWT role claims", async () => {
    const driverWithoutProfile = await h.actor("DRIVER");
    for (const actor of [
      otherCustomer, otherDriver, driverWithoutProfile,
      h.sign(otherCustomer.id, { role: "ADMIN" }), h.sign(otherDriver.id, { role: "ADMIN" }),
    ]) {
      expectHistoryError(await read(actor), 403, "FORBIDDEN", "Insufficient permissions");
    }
    expectHistoryError(await read(assignedDriver, unassigned), 403, "FORBIDDEN", "Insufficient permissions");
    const dispatcherWithCustomerClaim = await read(h.sign(dispatcher.id, { role: "CUSTOMER" }));
    assert.equal(dispatcherWithCustomerClaim.status, 200);
    assert.deepEqual(dispatcherWithCustomerClaim.body.events.map(event => event.eventId), eventIds);
  });

  await t.test("DH-AC-04 / DH-TC-ID-01: decoded UUIDs, precedence and neighboring routes", async () => {
    expectHistoryError(await read(owner, "not-a-uuid"), 400, "INVALID_REQUEST", "Invalid shipmentId");
    expectHistoryError(await read(owner, missingId), 404, "NOT_FOUND", "Shipment not found");
    expectHistoryError(await read(null, "not-a-uuid"), 401, "UNAUTHORIZED", "Bearer token required");
    expectHistoryError(await read("malformed-token", "not-a-uuid"), 401, "UNAUTHORIZED", "Invalid or expired token");
    const encodedId = "%" + s1.charCodeAt(0).toString(16) + s1.slice(1);
    const encoded = await read(owner, encodedId);
    assert.equal(encoded.status, 200);
    assert.equal(encoded.body.shipmentId, s1);
    const variant = await h.request<HistoryPage>("GET", `/API/V1/SHIPMENTS/${s1}/HiStOrY/`, owner);
    assert.equal(variant.status, 200);
    assert.deepEqual(variant.body.events.map(event => event.eventId), eventIds);

    const detail = await h.request("GET", `/api/v1/shipments/${s1}`, owner);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.id, s1);
    expectHistoryError(await h.request("GET", "/api/v1/shipments/not-a-uuid", owner),
      400, "INVALID_REQUEST", "Invalid shipmentId");
    const neighbor = await rawGet(h.base, "/api/v1/shipments/%ZZ", owner);
    assert.equal(neighbor.status, 400);
    assert.match(neighbor.contentType, /^text\/html\b/);
  });

  await t.test("DH-AC-04 / DH-TC-ID-01 / DH-F03: malformed raw History path returns JSON 400", async () => {
    for (const actor of [owner, undefined]) {
      const response = await rawGet(h.base, path("%ZZ"), actor);
      assert.equal(response.status, 400);
      assert.match(response.contentType, /^application\/json\b/);
      assert.deepEqual(JSON.parse(response.body), { code: "INVALID_REQUEST", message: "Invalid shipmentId" });
    }
  });

  await t.test("DH-AC-05 / TC-UC06-02: exact five-event pages and full total", async () => {
    for (const offset of [0, 2, 4]) {
      const result = await read(owner, s1, `?limit=2&offset=${offset}`);
      assert.equal(result.status, 200);
      assert.equal(result.body.total, 5);
      assert.equal(result.body.limit, 2);
      assert.equal(result.body.offset, offset);
      assert.deepEqual(result.body.events.map(event => event.eventId), eventIds.slice(offset, offset + 2));
    }
  });

  await t.test("DH-AC-06 / DH-TC-PAGE-01: defaults, bounds and scalar integer syntax", async () => {
    const defaults = await read(owner);
    assert.equal(defaults.status, 200);
    assert.equal(defaults.body.limit, 20);
    assert.equal(defaults.body.offset, 0);
    assert.deepEqual(await read(owner, s1, "?unrelated=ignored"), defaults);

    for (const [limit, offset, expectedIds] of [[1, 0, eventIds.slice(0, 1)], [100, 0, eventIds],
      [1, 2147483647, []]] as const) {
      const result = await read(owner, s1, `?limit=${limit}&offset=${offset}`);
      assert.equal(result.status, 200);
      assert.equal(result.body.limit, limit);
      assert.equal(result.body.offset, offset);
      assert.equal(result.body.total, 5);
      assert.deepEqual(result.body.events.map(event => event.eventId), expectedIds);
    }
    for (const param of ["limit", "offset"]) {
      for (const value of ["", "-1", "1.5", "text", "01", "%2B1", "%201", "1e0", "0x1", "9007199254740993"]) {
        expectHistoryError(await read(owner, s1, `?${param}=${value}`),
          400, "INVALID_REQUEST", "Invalid limit or offset");
      }
      expectHistoryError(await read(owner, s1, `?${param}=1&${param}=2`),
        400, "INVALID_REQUEST", "Invalid limit or offset");
    }
    for (const query of ["?limit=0", "?limit=101", "?offset=2147483648"]) {
      expectHistoryError(await read(owner, s1, query), 400, "INVALID_REQUEST", "Invalid limit or offset");
    }
  });

  await t.test("DH-AC-07 / TC-UC06-01 / DH-TC-ORDER-01: committed writer events and public field allowlist", async () => {
    const rows = await committedEvents(s1);
    assert.deepEqual(rows.map(row => [row.event_type, row.from_status, row.to_status]).sort(), [
      ["SHIPMENT_CREATED", null, "CREATED"],
      ["DRIVER_ASSIGNED", "CREATED", "ASSIGNED"],
      ["SHIPMENT_STATUS_CHANGED", "ASSIGNED", "PICKED_UP"],
      ["SHIPMENT_STATUS_CHANGED", "PICKED_UP", "IN_TRANSIT"],
      ["SHIPMENT_STATUS_CHANGED", "IN_TRANSIT", "FAILED_DELIVERY"],
    ].sort());
    const result = await read(owner);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      shipmentId: s1, total: 5, limit: 20, offset: 0,
      events: rows.map(row => ({
        eventId: row.event_id, eventType: row.event_type,
        fromStatus: row.from_status, toStatus: row.to_status, occurredAt: row.occurred_at.toISOString(),
        reason: row.to_status === "FAILED_DELIVERY" ? reason : null,
      })),
    });
    const otherEvents = (await committedEvents(s2)).map(row => row.event_id);
    assert.ok(otherEvents.every(id => !result.body.events.some(event => event.eventId === id)));
  });

  await t.test("DH-AC-07/09 / DH-TC-ORDER-01 / TC-UC06-03: tied timestamps and conditional reason", async () => {
    const id = await shipmentWithoutEvents();
    const stamp = "2026-01-02T03:04:05.000Z";
    const tiedIds = [
      "abcdef10-abcd-4abc-8abc-abcdef012345",
      "abcdef20-abcd-4abc-8abc-abcdef012345",
      "abcdef30-abcd-4abc-8abc-abcdef012345",
    ];
    await h.db.query(
      `INSERT INTO shipment_events
         (event_id, shipment_id, idempotency_key, event_type, from_status, to_status, payload, occurred_at)
       VALUES ($1, $4, $1::uuid::text, 'SHIPMENT_STATUS_CHANGED', 'IN_TRANSIT', 'FAILED_DELIVERY', '{}', $5),
              ($2, $4, $2::uuid::text, 'SHIPMENT_STATUS_CHANGED', 'IN_TRANSIT', 'FAILED_DELIVERY', '{"reason":null}', $5),
              ($3, $4, $3::uuid::text, 'SHIPMENT_CREATED', NULL, 'CREATED', '{"reason":"private fixture marker"}', $5)`,
      [tiedIds[2], tiedIds[1], tiedIds[0], id, stamp]);
    const result = await read(owner, id);
    assert.equal(result.status, 200);
    assert.equal(result.body.total, 3);
    assert.deepEqual(result.body.events.map(event => [event.eventId, event.occurredAt, event.reason]),
      tiedIds.map(eventId => [eventId, stamp, null]));
  });

  await t.test("DH-AC-08 / DH-TC-EMPTY-01: empty history and pages at and beyond total", async () => {
    const emptyId = await shipmentWithoutEvents();
    const before = await h.counts();
    assert.deepEqual(await read(owner, emptyId), {
      status: 200, body: { shipmentId: emptyId, events: [], total: 0, limit: 20, offset: 0 },
    });
    for (const offset of [5, 6]) {
      assert.deepEqual(await read(owner, s1, `?offset=${offset}`), {
        status: 200, body: { shipmentId: s1, events: [], total: 5, limit: 20, offset },
      });
    }
    assert.deepEqual(await h.counts(), before);
  });

  await t.test("DH-AC-09 / TC-UC06-03: trimmed failure reason is persisted and read back", async () => {
    const stored = (await committedEvents(s1)).find(row => row.to_status === "FAILED_DELIVERY");
    assert.ok(stored);
    assert.equal(stored.payload.reason, reason);
    const result = await read(owner);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.events.map(event => event.reason),
      result.body.events.map(event => event.eventId === stored.event_id ? reason : null));
  });

  await t.test("DH-AC-10 / DH-TC-READONLY-01: repeated reads preserve full shipment, driver, History and Outbox rows", async () => {
    const snapshot = () => Promise.all([h.state(s1), h.state(s2), h.state(unassigned), h.counts()]);
    const before = await snapshot();
    for (let i = 0; i < 2; i++) {
      assert.equal((await read(owner)).status, 200);
      assert.deepEqual((await read(owner, s1, "?offset=5")).body.events, []);
      assert.equal((await read(admin, s2)).status, 200);
    }
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("DH-AC-13 / DH-TC-DB-01: failed checkout returns JSON 503", async st => {
    const connect = st.mock.method(h.applicationPool, "connect", async () => {
      throw new Error("synthetic pool acquisition failure");
    });
    try {
      expectHistoryError(await read(owner), 503, "DATABASE_UNAVAILABLE", "Database unavailable");
      assert.equal(connect.mock.callCount(), 1);
    } finally {
      connect.mock.restore();
    }
    assert.equal((await read(owner)).status, 200);
  });

  await t.test("DH-AC-13 / DH-TC-DB-01 / DH-F04: query failure returns JSON 500, releases, and logs safe diagnostics", async st => {
    const client = await h.applicationPool.connect();
    const markers = ["synthetic-private-db-message", "synthetic-private-db-detail"];
    const fault = Object.assign(new Error(markers[0]), { detail: markers[1], code: "XX000" });
    const diagnostics: unknown[][] = [];
    const statements: unknown[] = [];
    const originalQuery = client.query;
    let releaseCount = 0;
    const originalRelease = client.release;
    try {
      st.mock.method(h.applicationPool, "connect", async () => client);
      st.mock.method(client, "release", (...args: Parameters<typeof client.release>) => {
        releaseCount++;
        originalRelease.apply(client, args);
      });
      st.mock.method(client, "query", (...args: unknown[]) => {
        statements.push(args[0]);
        if (typeof args[0] === "string" && /^SELECT COUNT\(\*\) AS total FROM shipment_events\b/.test(args[0])) {
          return Promise.reject(fault);
        }
        return Reflect.apply(originalQuery, client, args);
      });
      st.mock.method(console, "error", (...args: unknown[]) => { diagnostics.push(args); });

      expectHistoryError(await read(owner), 500, "INTERNAL_ERROR", "Could not get shipment history");
      assert.equal(statements.length, 3);
      assert.match(String(statements[0]), /FROM users/);
      assert.match(String(statements[1]), /FROM shipments/);
      assert.match(String(statements[2]), /COUNT\(\*\).*FROM shipment_events/);
      assert.equal(releaseCount, 1);
    } finally {
      st.mock.restoreAll();
      if (releaseCount === 0) originalRelease.call(client);
    }
    assert.equal((await read(owner)).status, 200);
    assert.equal(diagnostics.length, 1);
    const logged = inspect(diagnostics);
    for (const marker of markers) {
      assert.ok(!logged.includes(marker), `History diagnostics exposed ${marker}`);
    }
    assert.ok(!diagnostics.some(args => args.includes(fault)), "History diagnostics received the raw error");
  });
});
