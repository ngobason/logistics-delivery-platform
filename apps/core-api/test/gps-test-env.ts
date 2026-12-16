// Explicit, isolated endpoints: never inherit a developer's local/cloud database.
export const gpsTestEnv = {
  DB_HOST: "127.0.0.1", DB_PORT: "55433", POSTGRES_USER: "gps_test",
  POSTGRES_PASSWORD: "gps_test_local", POSTGRES_DB: "logistics_gps_test",
  REDIS_URL: "redis://127.0.0.1:56379",
  RABBITMQ_URL: "amqp://gps_test:gps_test_local@127.0.0.1:55672",
  JWT_SECRET: "gps-browser-e2e-isolated-test-key-only",
};
