import { createServer } from "node:http";

// Optional, container-local readiness probe. No public port or credentials.
export function startWorkerHealthServer(ready: () => boolean) {
  const configured = process.env.GPS_WORKER_HEALTH_PORT;
  if (!configured) return;
  const port = Number(configured);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("GPS_WORKER_HEALTH_PORT must be a port between 1 and 65535");
  }
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    const status = ready();
    res.writeHead(status ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ status: status ? "ok" : "unavailable", service: "gps-worker" }));
  });
  server.listen(port, "127.0.0.1");
  return server;
}
