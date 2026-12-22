import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import express from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import type { Pool } from "pg";
import { createBrowserSessions } from "../src/browser-session";
import { createLoginRouter } from "../src/login";
import { serveLogin } from "./helpers/login-http";

const userId = "00000000-0000-4000-8000-000000000001";
const secret = "fixture-only-session-secret-for-testing";

// Send the Host header exactly as the HTTPS ingress does. Fetch sets it from the socket URL.
function post(url: string, headers: Record<string, string>, body?: string) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, { method: "POST", headers }, res => {
      const responseHeaders = new Headers();
      for (const [name, values] of Object.entries(res.headers)) {
        if (values === undefined) continue;
        for (const value of Array.isArray(values) ? values : [values]) responseHeaders.append(name, value);
      }
      res.setEncoding("utf8");
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve(new Response(data || null, { status: res.statusCode, headers: responseHeaders })));
    });
    req.on("error", reject);
    req.end(body);
  });
}

for (const { label, host, publicOrigin } of [
  { label: "loopback HTTP" },
  { label: "canonical Cloud HTTPS Host", host: "logistics.example.invalid" },
  { label: "explicit HTTPS origin override", host: "internal.example.invalid", publicOrigin: "https://logistics.example.invalid" },
]) {
  test(`browser session restoration and logout (${label})`, async t => {
    let active = true, role = "CUSTOMER", unavailable = false;
    const records = new Map<string, string>();
    const db = { query: async () => ({ rows: active ? [{ id: userId, full_name: "Fixture", role,
      is_active: true, padded: false,
      password_hash: "$argon2id$v=19$m=19456,t=2,p=1$OtZi39LdFJ8kfLeTGKujBw$em4zoBSQcCbm8YcmanSh8SzuD1Gl/xctsmCd/+k8R6c",
    }] : [] }) } as unknown as Pick<Pool, "query">;
    const sessions = createBrowserSessions({
      async get(key) { if (unavailable) throw new Error(); return records.get(key) ?? null; },
      async put(key, value, ttl) { assert.ok(ttl > 0 && ttl <= 1800); records.set(key, value); },
      async remove(key) { if (unavailable) throw new Error(); records.delete(key); },
    }, db, () => secret, publicOrigin);
    const router = express.Router().use(sessions.router, createLoginRouter({
      db, readSecret: () => secret, admit: async () => 0, verify: async () => true, browserSessions: sessions,
    }));
    const api = await serveLogin(t, router);
    const headers = { Origin: publicOrigin ?? (host ? `https://${host}` : api.base),
      ...(host ? { Host: host } : {}), "X-Browser-Session": "1", "Sec-Fetch-Site": "same-origin" };
    const login = () => post(`${api.base}/api/v1/auth/login`, { ...headers, "Content-Type": "application/json" },
      JSON.stringify({ email: "fixture@example.invalid", password: "fixture-password" }));
    const call = (action: "session" | "logout", cookie: string, override?: Record<string, string>) =>
      post(`${api.base}/api/v1/auth/${action}`, { ...headers, Cookie: cookie, ...override });

    const first = await login();
    assert.equal(first.status, 200);
    const setCookie = first.headers.get("set-cookie")!;
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Max-Age=\d+/);
    if (host) assert.match(setCookie, /^__Host-logistics_session=.*; Path=\/;.*Secure/);
    else assert.match(setCookie, /^logistics_local_session=.*; Path=\/api\/v1\/auth;/);
    assert.equal(setCookie.includes("; Secure"), Boolean(host));
    assert.doesNotMatch(setCookie, /Domain=|fixture/);
    const cookie = setCookie.split(";")[0];
    const [key] = records.keys();
    assert.ok(!key.includes(cookie.split("=")[1]));
    assert.deepEqual(Object.keys(JSON.parse(records.get(key)!)).sort(), ["issuedAt", "userId"]);
    const original = jwt.decode((await first.json()).accessToken) as JwtPayload;
    assert.equal(original.exp! - original.iat!, 1800);

    const crossSite = await call("logout", cookie, {
      Origin: "https://other.example.invalid", "X-Forwarded-Host": "other.example.invalid", "X-Forwarded-Proto": "https",
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.headers.get("cache-control"), "no-store");
    assert.equal((await call("session", cookie, { "Sec-Fetch-Site": "same-site" })).status, 403);
    assert.equal((await call("session", cookie, { "X-Browser-Session": "" })).status, 403);
    assert.equal(records.size, 1);

    role = "DISPATCHER";
    const restored = await call("session", cookie);
    assert.equal(restored.status, 200);
    assert.equal(restored.headers.get("cache-control"), "no-store");
    assert.equal(restored.headers.get("set-cookie"), null);
    const body = await restored.json();
    assert.equal(body.user.role, "DISPATCHER");
    assert.equal((jwt.verify(body.accessToken, secret) as JwtPayload).exp, original.exp);

    unavailable = true;
    for (const action of ["session", "logout"] as const) {
      const transient = await call(action, cookie);
      assert.equal(transient.status, 503);
      assert.equal(transient.headers.get("set-cookie"), null);
    }
    unavailable = false;
    assert.equal((await call("session", cookie)).status, 200);
    const ended = await call("logout", cookie);
    assert.equal(ended.status, 204);
    assert.equal(ended.headers.get("cache-control"), "no-store");
    assert.match(ended.headers.get("set-cookie")!, /HttpOnly/);
    assert.equal((await call("session", cookie)).status, 401);
    assert.equal(records.size, 0);

    const next = (await login()).headers.get("set-cookie")!.split(";")[0];
    const [newKey] = records.keys();
    records.set(newKey, JSON.stringify({ userId, issuedAt: original.iat! - 1801 }));
    assert.equal((await call("session", next)).status, 401);
    const inactive = (await login()).headers.get("set-cookie")!.split(";")[0];
    active = false;
    assert.equal((await call("session", inactive)).status, 401);
    assert.equal(records.size, 0);
  });
}
