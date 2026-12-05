import { geocodingRouter } from "./geocoding";
import express from "express";
import "dotenv/config";
import { pool } from "./db";
import { shipmentsRouter } from "./shipments";
import { dispatchRouter } from "./dispatch";
import { statusRouter } from "./status";
import { shipmentsReadRouter } from "./shipments-read";
import { shipmentsListRouter } from "./shipments-list";
import { shipmentsHistoryRouter } from "./shipments-history";
import { gpsRouter } from "./gps-routes";
import { trackingRouter } from "./tracking-routes";
import { closeGpsPublisher } from "./gps-broker";
import { closeTrackingCache } from "./tracking-cache";
import { closeTrackingUpdates } from "./tracking-updates";

export const app = express();

const PORT = Number(process.env.PORT ?? 3000);

app.use(express.json());
app.use(shipmentsRouter);
app.use(dispatchRouter);
app.use(statusRouter);
app.use(shipmentsReadRouter);
app.use(shipmentsListRouter);
app.use(shipmentsHistoryRouter);
app.use(gpsRouter);
app.use(trackingRouter);
app.use(geocodingRouter);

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
  } catch (error) {
    console.error("Database connection failed:", error);

    res.status(503).json({
      status: "error",
      service: "postgres",
    });
  }
});

if (require.main === module) {
  const server = app.listen(PORT, () => console.log(`Core API running at http://localhost:${PORT}`));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
    server.close();
    server.closeAllConnections();
    void Promise.all([closeGpsPublisher(), closeTrackingCache(), closeTrackingUpdates(), pool.end()]);
  });
}
