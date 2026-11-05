import { defineConfig } from "@playwright/test";
import { gpsTestEnv } from "./test/gps-test-env";

Object.assign(process.env, gpsTestEnv);
export default defineConfig({
  testDir: "./test/browser",
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 12_000 },
  outputDir: "./test-results/gps",
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:5175", browserName: "chromium",
    trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: [
    { command: "node dist/server.js", url: "http://127.0.0.1:3101/health",
      env: { ...gpsTestEnv, PORT: "3101" }, reuseExistingServer: false },
    { command: "node ../frontend/node_modules/vite/bin/vite.js ../frontend --host 127.0.0.1 --port 5175 --strictPort",
      url: "http://127.0.0.1:5175", env: { API_PROXY_TARGET: "http://127.0.0.1:3101" }, reuseExistingServer: false },
  ],
});
