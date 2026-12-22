import { createGeocodingRuntime, observeGeocodingCleanup } from "./geocoding-runtime";
import { createAiEtaShadow } from "./ai-eta-shadow";
import express from "express";
import "dotenv/config";
import { createLoginAuthPool, pool } from "./db";
import { shipmentsRouter } from "./shipments";
import { dispatchRouter } from "./dispatch";
import { statusRouter } from "./status";
import { createShipmentsReadRouter } from "./shipments-read";
import { createShipmentsListRouter } from "./shipments-list";
import { shipmentsHistoryRouter } from "./shipments-history";
import { shipmentsJourneyRouter } from "./shipments-journey";
import { gpsRouter } from "./gps-routes";
import { createTrackingRouter } from "./tracking-routes";
import { closeGpsPublisher } from "./gps-broker";
import { closeTrackingCache } from "./tracking-cache";
import { closeTrackingUpdates } from "./tracking-updates";
import { createLoginRouter } from "./login";
import { createLoginLimiter } from "./login-limiter";
import { createAccountRouter } from "./account";
import { createBrowserSessions, createRedisBrowserSessionStore } from "./browser-session";
import { notificationInboxRouter } from "./notification-inbox-routes";
import { createMapsRuntime } from "./maps-render";

export const app = express();
const geocoding = createGeocodingRuntime();
const maps = createMapsRuntime();
const aiEta = createAiEtaShadow();
export const readAiEtaShadowDiagnostics = aiEta.diagnostics;
const loginLimiter = createLoginLimiter(process.env.REDIS_URL);
const accountLimiter = createLoginLimiter(process.env.REDIS_URL, "auth:password:{admission}");
const loginPool = createLoginAuthPool();
const sessionStore = createRedisBrowserSessionStore(process.env.REDIS_URL);
const browserSessions = createBrowserSessions(sessionStore, loginPool, () => process.env.JWT_SECRET,
  process.env.BROWSER_SESSION_ORIGIN);

const PORT = Number(process.env.PORT ?? 3000);

app.use(browserSessions.router);
app.use(createLoginRouter({ db: loginPool, admit: loginLimiter.admit, browserSessions,
  readSecret: () => process.env.JWT_SECRET, concurrency: process.env.LOGIN_HASH_CONCURRENCY,
  trustedProxy: process.env.LOGIN_TRUSTED_PROXY_IP }));
app.use(createAccountRouter({ db: loginPool, readSecret: () => process.env.JWT_SECRET,
  admitPassword: accountLimiter.admit, concurrency: process.env.LOGIN_HASH_CONCURRENCY,
  trustedProxy: process.env.LOGIN_TRUSTED_PROXY_IP }));
app.use("/api/v1/maps", maps.router);
app.use(express.json());
app.use(notificationInboxRouter);
app.use(shipmentsRouter);
app.use(dispatchRouter);
app.use(statusRouter);
app.use(createShipmentsReadRouter(aiEta.shadow, aiEta.resolver));
app.use(createShipmentsListRouter(aiEta.shadow, aiEta.resolver));
app.use(shipmentsHistoryRouter);
app.use(shipmentsJourneyRouter);
app.use(gpsRouter);
app.use(createTrackingRouter(aiEta.shadow, {}, aiEta.resolver));
app.use(geocoding.router);

app.get(["/health", "/api/v1/health"], (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "core-api",
  });
});

app.get("/health/db", async (_req, res) => {
  try {
    const result = await pool.query(
      "SELECT current_database() AS database_name"
    );

    res.status(200).json({
      status: "ok",
      service: "postgres",
      database: result.rows[0].database_name,
    });
  } catch {
    console.error("Database connection failed");

    res.status(503).json({
      status: "error",
      service: "postgres",
    });
  }
});

if (require.main === module) {
  const server = app.listen(PORT, () => console.log(`Core API running at http://localhost:${PORT}`));
  let shuttingDown = false;

  function startCleanup(resource: string, close: () => void | Promise<void>): Promise<void> {
    let cleanup: Promise<void>;
    try {
      cleanup = Promise.resolve(close());
    } catch (error) {
      cleanup = Promise.reject(error);
    }
    void cleanup.catch(() => {
      if (!process.exitCode || process.exitCode === "0") process.exitCode = 1;
      console.error(`Core shutdown cleanup failed: ${resource}`);
    });
    return cleanup;
  }

  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    void startCleanup("ai-eta-shadow", aiEta.close); // Stop admission before asynchronous HTTP/resource cleanup.
    void startCleanup("maps-runtime", maps.close);

    const geocodingCleanup = startCleanup("geocoding-runtime", () => geocoding.close());
    void startCleanup("geocoding-observer", async () => {
      // The observer bounds reporting. The original Promise still reports any late failure.
      const status = await observeGeocodingCleanup(geocodingCleanup);
      if (status === "incomplete") console.error("Geocoding cleanup is still pending after 10 seconds");
    });

    void startCleanup("http-server", () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }));
    void startCleanup("http-connections", () => server.closeAllConnections());
    void startCleanup("gps-publisher", closeGpsPublisher);
    void startCleanup("tracking-cache", closeTrackingCache);
    void startCleanup("tracking-updates", closeTrackingUpdates);
    void startCleanup("login-redis", loginLimiter.close);
    void startCleanup("account-redis", accountLimiter.close);
    void startCleanup("session-redis", sessionStore.close);
    void startCleanup("login-pool", () => loginPool.end());
    void startCleanup("core-pool", () => pool.end());
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
}
