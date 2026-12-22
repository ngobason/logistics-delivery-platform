import { defineConfig } from "@playwright/test";

// Only the Vite frontend is started. Browser fixtures intercept every Core request.
process.env.MAPS_BROWSER_FIXTURE = "1";
export default defineConfig({
  testDir: "./test/browser",
  testMatch: "delivery-route.spec.ts",
  grep: /Azure Maps/,
  workers: 1,
  timeout: 45_000,
  outputDir: "./test-results/maps",
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:5189", browserName: "chromium" },
  webServer: {
    command: "node ../frontend/node_modules/vite/bin/vite.js ../frontend --host 127.0.0.1 --port 5189 --strictPort",
    url: "http://127.0.0.1:5189",
    env: { VITE_EXTERNAL_PROVIDERS: "azure", API_PROXY_TARGET: "http://127.0.0.1:1" },
    reuseExistingServer: false,
  },
});
