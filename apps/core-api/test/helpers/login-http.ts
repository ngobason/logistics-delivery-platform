import { once } from "node:events";
import type { TestContext } from "node:test";
import express, { type Router } from "express";

export async function serveLogin(t: TestContext, router: Router, business?: Router) {
  const app = express().use(router);
  if (business) app.use(business);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    async post(body: unknown, headers?: Record<string, string>) {
      const response = await fetch(`${base}/api/v1/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: response.status, headers: response.headers, body: await response.json() };
    },
  };
}
