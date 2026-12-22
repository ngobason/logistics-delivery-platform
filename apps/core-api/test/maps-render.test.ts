import assert from "node:assert/strict";
import test, { before, mock, type TestContext } from "node:test";
import { once } from "node:events";
import express from "express";
import jwt from "jsonwebtoken";
import type { MapsOperation, MapsQuota } from "../src/maps-limits";

let createMapsRuntime: typeof import("../src/maps-render").createMapsRuntime;
before(() => {
  const dotenv = require("dotenv") as typeof import("dotenv");
  const loader = mock.method(dotenv, "config", () => ({ parsed: {} }));
  try {
    createMapsRuntime = require("../src/maps-render").createMapsRuntime;
  } finally {
    loader.mock.restore();
  }
});

const secret = "maps-fixture-jwt-only";
const key = "maps-fixture-subscription-only";
const actor = "5dac8a78-a8e4-4ef6-ac39-978a8f0d7b9d";
const token = jwt.sign({}, secret, { subject: actor, expiresIn: 120 });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAAAAAB5Gfe6AAAAVElEQVR42u3BAQEAAACAkP6v7ggKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGAEPAAEccgnDAAAAAElFTkSuQmCC", "base64");
const bounds = "zoom=15&west=105&south=20&east=106&north=22";
const coordinates = { origin: { latitude: 21, longitude: 105.8 }, destination: { latitude: 21.03, longitude: 105.9 } };
const routePayload = {
  type: "FeatureCollection", features: [
    { type: "Feature", geometry: { type: "Point", coordinates: [105.8, 21] }, properties: { type: "Waypoint" } },
    {
      type: "Feature", geometry: { type: "MultiLineString", coordinates: [[[105.8, 21], [105.85, 21.01], [105.9, 21.03]]] },
      properties: { type: "RoutePath", distanceInMeters: 1234, durationInSeconds: 210 },
    },
  ],
};

type Options = NonNullable<Parameters<typeof createMapsRuntime>[0]>;
async function fixture(t: TestContext, options: Options = {}) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const admitted: MapsOperation[] = [];
  const quota: MapsQuota = {
    async reserve(operation, id) { assert.equal(id, actor); admitted.push(operation); return 0; },
    close() {},
  };
  const runtime = createMapsRuntime({
    env: { MAPS_PROVIDER: "azure", AZURE_MAPS_SUBSCRIPTION_KEY: key, JWT_SECRET: secret },
    auth: { lookupActor: async () => ({ role: "CUSTOMER" }), close: async () => {} },
    quota,
    async fetchRequest(input, init) {
      const url = new URL(String(input));
      calls.push({ url, init: init! });
      if (url.pathname === "/map/tile") return new Response(png, { headers: { "Content-Type": "image/png" } });
      if (url.pathname === "/map/attribution") return Response.json({ copyrights: ["<a>&copy; Fixture data provider</a>"] });
      assert.equal(url.pathname, "/route/directions");
      assert.equal(url.search, "?api-version=2025-01-01");
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init.headers).get("Content-Type"), "application/geo+json");
      assert.deepEqual(JSON.parse(String(init.body)), {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: { type: "Point", coordinates: [105.8, 21] },
            properties: { pointIndex: 0, pointType: "waypoint" } },
          { type: "Feature", geometry: { type: "Point", coordinates: [105.9, 21.03] },
            properties: { pointIndex: 1, pointType: "waypoint" } },
        ],
        maxRouteCount: 1, optimizeRoute: "fastestWithoutTraffic", routeOutputOptions: ["routePath"], travelMode: "driving",
      });
      return Response.json(routePayload, { headers: { "Content-Type": "application/geo+json" } });
    },
    ...options,
  });
  const app = express();
  app.use("/api/v1/maps", runtime.router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send = (path: string, init: RequestInit = {}, bearer = token) => fetch(
    `http://127.0.0.1:${address.port}/api/v1/maps${path}`,
    { ...init, headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...init.headers } });
  const route = (body: unknown = coordinates) => send("/route", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  t.after(async () => {
    server.closeAllConnections();
    await runtime.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { calls, admitted, send, route, runtime };
}

test("fixed authenticated Render and Route APIs and normalized responses", async t => {
  const f = await fixture(t);
  const tile = await f.send("/tiles/15/26013/14430");
  assert.equal(tile.status, 200);
  assert.equal(tile.headers.get("content-type"), "image/png");
  assert.equal(tile.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Buffer.from(await tile.arrayBuffer()), png);
  const attr = await f.send(`/attribution?${bounds}`);
  assert.equal(attr.status, 200);
  assert.deepEqual(await attr.json(), { copyrights: ["<a>&copy; Fixture data provider</a>"] });
  const route = await f.route();
  assert.equal(route.status, 200);
  assert.deepEqual(await route.json(), {
    positions: [[21, 105.8], [21.01, 105.85], [21.03, 105.9]], distanceMeters: 1234, durationSeconds: 210,
  });
  assert.deepEqual(f.admitted, ["tile", "attribution", "route"]);
  for (const call of f.calls) {
    assert.equal(call.url.origin, "https://atlas.microsoft.com");
    assert.equal(call.url.href.includes(key), false);
    assert.equal(new Headers(call.init.headers).get("subscription-key"), key);
    assert.equal(new Headers(call.init.headers).has("Authorization"), false);
    assert.equal(call.init.redirect, "error");
  }
  assert.equal(f.calls[0].url.searchParams.get("api-version"), "2024-04-01");
  assert.equal(f.calls[0].url.searchParams.get("tilesetId"), "microsoft.base.road");
  assert.equal(f.calls[0].url.searchParams.get("tileSize"), "256");
  assert.equal(f.calls[1].url.searchParams.get("bounds"), "105,20,106,22");
});

test("parses the observed RoutePath shape and rejects an empty path with a valid summary", async t => {
  // Representative points only. This is a synthetic fixture, not an 18-point capture.
  let positions = [[[106.70126, 10.7766], [106.7002, 10.7779], [106.69884, 10.77964]]];
  const f = await fixture(t, { fetchRequest: async () => Response.json({
    type: "FeatureCollection",
    features: [routePayload.features[0], {
      type: "Feature",
      geometry: { type: "MultiLineString", coordinates: positions },
      properties: { type: "RoutePath", distanceInMeters: 730, durationInSeconds: 150, durationTrafficInSeconds: 210 },
    }],
  }, { headers: { "Content-Type": "application/geo+json; charset=utf-8" } }) });
  const route = await f.route();
  assert.equal(route.status, 200);
  assert.deepEqual(await route.json(), {
    positions: [[10.7766, 106.70126], [10.7779, 106.7002], [10.77964, 106.69884]],
    distanceMeters: 730, durationSeconds: 150,
  });
  positions = [];
  const empty = await f.route();
  assert.equal(empty.status, 502);
  assert.equal((await empty.json()).code, "MAPS_PROVIDER_ERROR");
});

function withRouteGeometry(geometry: unknown) {
  return { ...routePayload, features: [
    routePayload.features[0], { ...routePayload.features[1], geometry },
  ] };
}

test("projects elevated positions and joins parts only at matching horizontal endpoints", async t => {
  for (const [name, lines] of [
    ["single elevated part", [[[105.8, 21, 52], [105.85, 21.01], [105.9, 21.03, -2]]]],
    ["two ordered parts sharing an endpoint", [[[105.8, 21], [105.85, 21.01, 52]], [[105.85, 21.01, 54], [105.9, 21.03]]]],
  ] as const) {
    await t.test(name, async sub => {
      const f = await fixture(sub, { fetchRequest: async () =>
        Response.json(withRouteGeometry({ type: "MultiLineString", coordinates: lines })) });
      const result = await f.route();
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), {
        positions: [[21, 105.8], [21.01, 105.85], [21.03, 105.9]], distanceMeters: 1234, durationSeconds: 210,
      });
    });
  }
});

test("falls back for disjoint parts and malformed route geometry", async t => {
  let lines: unknown;
  const f = await fixture(t, { fetchRequest: async () =>
    Response.json(withRouteGeometry({ type: "MultiLineString", coordinates: lines })) });
  for (const candidate of [
    [[[105.8, 21], [105.85, 21.01]], [[105.86, 21.01], [105.9, 21.03]]],
    [[[179, 21], [180, 21]], [[-180, 21], [-179, 21]]],
    [[[105.8, 21], [105.9]]],
    [[[105.8, 21], [105.9, 91]]],
    [[[105.8, 21], [105.9, 21, "5"]]],
    [[[105.8, 21], [105.9, 21, null]]],
    [[[105.8, 21], [105.9, 21, 5, 7]]],
    [[[105.8, 21]]],
  ]) {
    lines = candidate;
    const result = await f.route();
    assert.equal(result.status, 502);
    assert.deepEqual(await result.json(), { code: "MAPS_PROVIDER_ERROR", message: "Maps provider returned an error" });
  }
});

test("requires an active account and restricts roles without contacting the provider", async t => {
  let role: string | null = "ADMIN";
  const f = await fixture(t, { auth: {
    lookupActor: async () => role === null ? null : { role },
    close: async () => {},
  } });
  for (const bearer of ["", "invalid", jwt.sign({}, secret, { subject: actor, expiresIn: -1 })]) {
    assert.equal((await f.send("/tiles/0/0/0", {}, bearer)).status, 401);
  }
  role = null;
  assert.equal((await f.send("/tiles/0/0/0")).status, 401);
  role = "UNKNOWN";
  assert.equal((await f.send("/tiles/0/0/0")).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal(f.admitted.length, 0);
  for (const allowed of ["ADMIN", "DRIVER", "DISPATCHER", "CUSTOMER"]) {
    role = allowed;
    assert.equal((await f.send("/tiles/0/0/0")).status, 200);
  }
});

test("rejects arbitrary upstream parameters, invalid coordinates, bodies, methods and paths", async t => {
  const f = await fixture(t);
  for (const path of ["/tiles/23/0/0", "/tiles/1/2/0", "/tiles/1/0/-1", "/tiles/1/00/0",
    "/tiles/0/0/0?url=https://example.invalid", "/tiles/0/0/0?subscription-key=fixture",
    `/attribution?${bounds}&west=105`, `/attribution?${bounds}&tilesetId=other`,
    "/attribution?zoom=15&west=106&south=20&east=105&north=22", "/attribution?zoom=1&west=-181&south=20&east=1&north=22"]) {
    assert.equal((await f.send(path)).status, 400, path);
  }
  assert.equal((await f.send("/proxy/anything")).status, 404);
  assert.equal((await f.send("/tiles/0/0/0", { method: "HEAD" })).status, 404);
  assert.equal((await f.route({ ...coordinates, travelMode: "truck" })).status, 400);
  assert.equal((await f.route({ ...coordinates, origin: { latitude: 91, longitude: 0 } })).status, 400);
  assert.equal((await f.route({ ...coordinates, origin: { latitude: "21", longitude: 0 } })).status, 400);
  const invalid = await f.send("/route", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { code: "INVALID_REQUEST", message: "Invalid Maps request" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.admitted.length, 0);
});

test("fails closed on quota, Redis failure and disabled/missing credential", async t => {
  let delay = 12;
  const f = await fixture(t, { quota: {
    async reserve() {
      if (delay < 0) throw new Error(`Sensitive diagnostic ${key}`);
      return delay;
    }, close() {},
  } });
  const limited = await f.send("/tiles/0/0/0");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "12");
  delay = -1;
  const failure = await f.route();
  assert.equal(failure.status, 503);
  assert.equal((await failure.text()).includes(key), false);
  assert.equal(f.calls.length, 0);
  for (const mode of ["disabled", "azure"]) {
    const disabled = await fixture(t, { env: { MAPS_PROVIDER: mode, JWT_SECRET: secret } });
    assert.equal((await disabled.send("/tiles/0/0/0")).status, 503);
    assert.equal((await disabled.send("/tiles/0/0/0", {}, "")).status, 401);
    assert.equal(disabled.admitted.length, 0);
    assert.equal(disabled.calls.length, 0);
  }
});

test("normalizes provider errors without forwarding credentials or application-auth statuses", async t => {
  let response: () => Response = () => new Response(key, { status: 401 });
  const f = await fixture(t, { fetchRequest: async () => response() });
  for (const status of [401, 403, 500, 302, 400]) {
    response = () => new Response(key, { status });
    const result = await f.send("/tiles/0/0/0");
    assert.equal(result.status, 502);
    assert.equal((await result.text()).includes(key), false);
  }
  response = () => new Response(key, { status: 429 });
  assert.equal((await f.send("/tiles/0/0/0")).status, 503);
  response = () => new Response("not-png", { headers: { "Content-Type": "image/png" } });
  assert.equal((await f.send("/tiles/0/0/0")).status, 502);
  response = () => Response.json({ copyrights: [key] });
  assert.equal((await f.send(`/attribution?${bounds}`)).status, 502);
  response = () => Response.json({ type: "FeatureCollection", features: [] });
  const empty = await f.route();
  assert.equal(empty.status, 404);
  assert.equal((await empty.json()).code, "MAPS_ROUTE_NOT_FOUND");
  response = () => new Response("Unexpected upstream error", { status: 404 });
  const upstream404 = await f.route();
  assert.equal(upstream404.status, 502);
  assert.equal((await upstream404.json()).code, "MAPS_PROVIDER_ERROR");
  response = () => Response.json({ type: "FeatureCollection", features: [{ properties: { type: "RoutePath" } }] });
  assert.equal((await f.route()).status, 502);
  assert.equal(f.admitted.length, 11);
});

test("upstream timeout aborts fetch and returns a fixed 504", async t => {
  let aborted = false;
  const f = await fixture(t, { upstreamTimeoutMs: 25, fetchRequest: async (_url, init) => {
    const signal = init!.signal!;
    return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => {
      aborted = true; reject(signal.reason);
    }, { once: true }));
  } });
  const result = await f.route();
  assert.equal(result.status, 504);
  assert.equal(aborted, true);
  assert.equal(f.admitted.length, 1);
});

test("bounds concurrent upstream work, cancels disconnected and shutdown requests", async t => {
  const signals: AbortSignal[] = [];
  const f = await fixture(t, { fetchRequest: async (_url, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const callers = Array.from({ length: 8 }, () => new AbortController());
  const requests = callers.map(caller => f.send("/tiles/0/0/0", { signal: caller.signal }).catch(() => null));
  const deadline = Date.now() + 1500;
  while (signals.length < 8 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(signals.length, 8);
  assert.equal((await f.send("/tiles/0/0/0")).status, 503);
  assert.equal(f.admitted.length, 8);
  callers[0].abort();
  await requests[0];
  while (!signals[0].aborted && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(signals[0].aborted, true);
  await f.runtime.close();
  await Promise.all(requests);
  assert.equal(signals.every(signal => signal.aborted), true);
});
