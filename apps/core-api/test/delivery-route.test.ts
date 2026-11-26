import test from "node:test";
import assert from "node:assert/strict";
import { fetchDeliveryRoute, isCoordinates } from "../../frontend/src/delivery-route";

const origin = { latitude: 21.0285, longitude: 105.8542 };
const destination = { latitude: 21.0338, longitude: 105.8142 };
const endpoint = "https://routing.test/route/v1/driving/";
const valid = { code: "Ok", routes: [{ distance: 4500, duration: 720,
  geometry: { type: "LineString", coordinates: [[105.8542, 21.0285], [105.85, 21.03], [105.8142, 21.0338]] } }] };

test("routing uses OSRM longitude/latitude and converts road geometry to Leaflet latitude/longitude", async t => {
  let requested = "";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requested = url;
    return Response.json(valid);
  });
  const result = await fetchDeliveryRoute(origin, destination, endpoint, new AbortController().signal);
  assert.equal(requested, "https://routing.test/route/v1/driving/105.8542,21.0285;105.8142,21.0338?overview=full&geometries=geojson&steps=false&alternatives=false");
  assert.deepEqual(result, { positions: [[21.0285, 105.8542], [21.03, 105.85], [21.0338, 105.8142]],
    distanceMeters: 4500, durationSeconds: 720 });
});

test("routing errors and invalid road geometry cannot turn into a fabricated straight line", async t => {
  const invalid = [
    { code: "NoRoute" }, { code: "NoSegment" }, { code: "Ok", routes: [] },
    { code: "Ok", routes: [{ ...valid.routes[0], distance: -1 }] },
    { code: "Ok", routes: [{ ...valid.routes[0], duration: null }] },
    { code: "Ok", routes: [{ ...valid.routes[0], geometry: { type: "LineString", coordinates: [[105, 21], [500, 100]] } }] },
    { code: "Ok", routes: [{ ...valid.routes[0], geometry: { type: "LineString", coordinates: [[105, 21]] } }] },
  ];
  for (const body of invalid) {
    const mock = t.mock.method(globalThis, "fetch", async () => Response.json(body));
    await assert.rejects(fetchDeliveryRoute(origin, destination, endpoint, new AbortController().signal));
    mock.mock.restore();
  }
  t.mock.method(globalThis, "fetch", async () => new Response("Unavailable", { status: 503 }));
  await assert.rejects(fetchDeliveryRoute(origin, destination, endpoint, new AbortController().signal), /Hệ thống sẽ thử lại/);
});

test("browser network failures and malformed provider responses have a readable retry message", async t => {
  let mock = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(fetchDeliveryRoute(origin, destination, endpoint, new AbortController().signal), /Hệ thống sẽ thử lại/);
  mock.mock.restore();
  for (const body of ["null", "<html>Bad gateway</html>"]) {
    mock = t.mock.method(globalThis, "fetch", async () => new Response(body));
    await assert.rejects(fetchDeliveryRoute(origin, destination, endpoint, new AbortController().signal), /Hệ thống sẽ thử lại/);
    mock.mock.restore();
  }
});

test("routing forwards cancellation and validates missing or invalid destination coordinates", async t => {
  const controller = new AbortController();
  controller.abort();
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.equal(options.signal, controller.signal);
    options.signal!.throwIfAborted();
  });
  await assert.rejects(fetchDeliveryRoute(origin, destination, endpoint, controller.signal), { name: "AbortError" });
  assert.equal(isCoordinates({ latitude: 0, longitude: 0 }), true);
  for (const value of [null, undefined, { latitude: NaN, longitude: 105 }, { latitude: 21, longitude: Infinity },
    { latitude: 91, longitude: 105 }, { latitude: 21, longitude: -181 }]) {
    assert.equal(isCoordinates(value), false);
  }
});
