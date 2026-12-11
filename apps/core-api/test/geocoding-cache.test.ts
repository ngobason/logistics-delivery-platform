import assert from "node:assert/strict";
import test from "node:test";
import { createGeocodingCache } from "../src/geocoding-cache";
import { parseGeocodingQuery } from "../src/geocoding";

const point = (index: number) => ({ lat: "0", lon: String(index / 1000) });

test("LRU hits keep the write-time TTL and expired entries miss at the exact boundary", () => {
  const cache = createGeocodingCache("mock", "vi");
  assert.equal(cache.read(point(0), 0), undefined);
  assert.equal(cache.write(point(0), "First address", 100), true);
  assert.equal(cache.read(point(0), 900_099), "First address");
  assert.equal(cache.read(point(0), 900_100), undefined);
  for (const address of ["", "   ", " Leading", "x".repeat(1025)]) {
    assert.equal(cache.write(point(0), address, 900_100), false);
  }
  assert.equal(cache.read(point(0), 900_100), undefined);
});

test("stores 1000 entries and evicts the least recently used after a hit", () => {
  const cache = createGeocodingCache("mock", "vi");
  for (let i = 0; i < 1000; i++) cache.write(point(i), "Address " + i, 0);
  for (let i = 999; i >= 0; i--) assert.equal(cache.read(point(i), 1), "Address " + i);

  cache.write(point(1000), "New address", 2);
  assert.equal(cache.read(point(999), 2), undefined);
  assert.equal(cache.read(point(0), 2), "Address 0");
  for (let i = 1; i < 999; i++) assert.equal(cache.read(point(i), 2), "Address " + i);
  assert.equal(cache.read(point(1000), 2), "New address");
});

test("purges an expired recently used entry before evicting any live entry", () => {
  const cache = createGeocodingCache("mock", "vi");
  cache.write(point(0), "Expiring", 0);
  for (let i = 1; i < 1000; i++) cache.write(point(i), "Live", 1);
  assert.equal(cache.read(point(0), 899_999), "Expiring");
  cache.write(point(1000), "New", 900_000);

  assert.equal(cache.read(point(0), 900_000), undefined);
  for (let i = 1; i < 1000; i++) assert.equal(cache.read(point(i), 900_000), "Live");
  assert.equal(cache.read(point(1000), 900_000), "New");
});

test("uses canonical coordinates without rounding and isolates provider/language instances", () => {
  const expanded = parseGeocodingQuery("/reverse?lat=00021.00000001&lon=-0.00000000");
  const equivalent = parseGeocodingQuery("/reverse?lon=0&lat=21.00000001");
  const nearby = parseGeocodingQuery("/reverse?lat=21.00000002&lon=0");
  assert.ok(expanded && equivalent && nearby);
  const cache = createGeocodingCache("mock", "vi");
  const anotherProvider = createGeocodingCache("other", "vi");
  const anotherLanguage = createGeocodingCache("mock", "en");
  cache.write(expanded, "Vietnamese result", 0);

  assert.equal(cache.read(equivalent, 0), "Vietnamese result");
  assert.equal(cache.read(nearby, 0), undefined);
  assert.equal(anotherProvider.read(equivalent, 0), undefined);
  assert.equal(anotherLanguage.read(equivalent, 0), undefined);
  anotherLanguage.write(equivalent, "English result", 0);
  assert.equal(cache.read(equivalent, 0), "Vietnamese result");
  assert.equal(anotherLanguage.read(equivalent, 0), "English result");
});
