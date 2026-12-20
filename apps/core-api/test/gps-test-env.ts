// Explicit, isolated endpoints: never inherit a developer's local/cloud database.
const defaults = {
  DB_HOST: "127.0.0.1", DB_PORT: "55433", POSTGRES_USER: "gps_test",
  POSTGRES_PASSWORD: "gps_test_local", POSTGRES_DB: "logistics_gps_test",
  REDIS_URL: "redis://127.0.0.1:56379",
  RABBITMQ_URL: "amqp://gps_test:gps_test_local@127.0.0.1:55672",
  JWT_SECRET: "gps-browser-e2e-isolated-test-key-only",
};

const mode = process.env.GPS_E2E_ISOLATED;
if (mode !== undefined && mode !== "0" && mode !== "1") throw new Error("Invalid GPS_E2E_ISOLATED");
export const isolatedBrowser = mode === "1";
if (isolatedBrowser && process.env.GPS_E2E_CONTAINERS === "1") {
  throw new Error("Isolated browser fixtures require local application processes");
}
export const gpsTestEnv = isolatedBrowser ? {
  ...defaults, DB_PORT: "55434",
  REDIS_URL: "redis://127.0.0.1:56380",
  RABBITMQ_URL: defaults.RABBITMQ_URL.replace(":55672", ":55674"),
  AI_ETA_ENABLED: "false",
} : defaults;
if (isolatedBrowser) {
  for (const [key, value] of Object.entries(gpsTestEnv)) {
    if (process.env[key] !== undefined && process.env[key] !== value) {
      throw new Error("Conflicting isolated browser setting " + key);
    }
  }
}
