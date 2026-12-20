import { createServer } from "node:http";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { gpsTestEnv } from "../gps-test-env";

export const etaBroker = process.env.ETA_TEST_RABBITMQ_VHOST === "eta-c45-test"
  ? gpsTestEnv.RABBITMQ_URL + "/eta-c45-test" : undefined;

// Count incoming requests without retaining features. The GPS child inherits
// the same endpoint, so calls from either process are observable.
export async function monitorInference(t: TestContext) {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    res.writeHead(503).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing probe port");
  const env = {
    AI_ETA_ENABLED: "true", AI_ETA_URL: "http://127.0.0.1:" + address.port,
    AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "50", AI_ETA_MAX_IN_FLIGHT: "1",
  };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  });
  return { env, get calls() { return calls; } };
}
