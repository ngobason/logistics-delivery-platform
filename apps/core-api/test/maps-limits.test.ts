import assert from "node:assert/strict";
import test from "node:test";
import { createMapsQuota } from "../src/maps-limits";

const url = process.env.MAPS_TEST_REDIS_URL;
test("Redis atomically enforces per-actor and monthly Maps budgets across runtime restart", {
  skip: !url ? "Requires a disposable, empty loopback Redis fixture" : false,
}, async t => {
  assert.equal(new URL(url!).hostname, "127.0.0.1", "Use only the isolated local fixture");
  const limits = { tileMonthly: 3, routeMonthly: 1, tilePerMinute: 2 };
  const quota = createMapsQuota(url, limits);
  t.after(() => quota.close());
  const results = await Promise.all(Array.from({ length: 3 }, () => quota.reserve("tile", "actor-one")));
  assert.equal(results.filter(delay => delay === 0).length, 2);
  assert.equal(results.filter(delay => delay > 0).length, 1);
  assert.equal(await quota.reserve("tile", "actor-two"), 0);
  assert.ok(await quota.reserve("tile", "actor-three") > 60);
  assert.equal(await quota.reserve("route", "actor-one"), 0);
  assert.ok(await quota.reserve("route", "actor-two") > 60);
  assert.equal(await quota.reserve("attribution", "actor-one"), 0);
  quota.close();
  const restarted = createMapsQuota(url, limits);
  t.after(() => restarted.close());
  assert.ok(await restarted.reserve("tile", "actor-four") > 60);
  assert.ok(await restarted.reserve("route", "actor-four") > 60);
  assert.equal(await restarted.reserve("attribution", "actor-four"), 0);
});
