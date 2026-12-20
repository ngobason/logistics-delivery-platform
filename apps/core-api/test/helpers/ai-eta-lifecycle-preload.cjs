"use strict";
// Test-only observers forward every production call and real HTTP request.
const Module = require("node:module");
const path = require("node:path");
const http = require("node:http");
if (!process.send) throw new Error("Lifecycle probe requires IPC");
const report = (event, detail) => process.send?.({ event, detail });
const wrap = (target, name, label) => {
  const original = target[name];
  target[name] = function (...args) {
    report(label);
    return original.apply(this, args);
  };
};
const observed = new WeakSet();
const load = Module._load;
Module._load = function (request, parent, main) {
  const value = load.apply(this, arguments);
  const file = Module._resolveFilename(request, parent, main);
  if (path.dirname(file) !== path.join(process.cwd(), "dist") || observed.has(value)) return value;
  observed.add(value);
  const name = path.basename(file);
  if (name === "ai-eta-client.js") {
    const create = value.createAiEtaClient;
    value.createAiEtaClient = function (...args) {
      report("client-created");
      const client = create(...args);
      const predict = client.predict;
      client.predict = async function (...input) {
        report("predict");
        const result = await predict.apply(this, input);
        report("result", result.kind === "ok" ? "ok" : result.reason);
        return result;
      };
      wrap(client, "close", "client-close");
      return client;
    };
  }
  if (name === "ai-eta-shadow.js") {
    const create = value.createAiEtaShadow;
    value.createAiEtaShadow = function (...args) {
      report("shadow-created");
      const runtime = create(...args);
      wrap(runtime, "close", "shadow-close");
      return runtime;
    };
  }
  if (name === "db.js") {
    wrap(value.pool, "end", "core-pool-end");
    for (const [factory, label] of [["createLoginAuthPool", "login-pool-end"], ["createGeocodingAuthPool", "geocoding-pool-end"]]) {
      const create = value[factory];
      value[factory] = function (...args) {
        const pool = create(...args);
        wrap(pool, "end", label);
        return pool;
      };
    }
  }
  for (const [moduleName, method, label] of [
    ["gps-broker.js", "closeGpsPublisher", "gps-close"],
    ["tracking-cache.js", "closeTrackingCache", "cache-close"],
    ["tracking-updates.js", "closeTrackingUpdates", "updates-close"],
  ]) if (name === moduleName) wrap(value, method, label);
  if (name === "login-limiter.js") {
    const create = value.createLoginLimiter;
    value.createLoginLimiter = function (...args) {
      const limiter = create(...args);
      wrap(limiter, "close", "limiter-close");
      return limiter;
    };
  }
  return value;
};
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  this.once("listening", () => report("listening", this.address().port));
  wrap(this, "close", "http-close");
  wrap(this, "closeAllConnections", "http-connections-close");
  return listen.apply(this, args);
};
// Keep IPC open until the parent has delivered both real OS signals and
// observed cancellation. No production signal handler is replaced.
process.on("SIGTERM", () => report("sigterm"));
process.on("uncaughtExceptionMonitor", () => report("fatal"));
process.on("message", message => {
  if (message === "disconnect") process.disconnect();
});
