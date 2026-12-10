"use strict";

// Loaded only by the isolated child. Forward calls to production unchanged
// except for the loopback bind, network guard and explicitly selected test doubles.
const fs = require("node:fs");
const dgram = require("node:dgram");
const http = require("node:http");
const Module = require("node:module");
const net = require("node:net");
const path = require("node:path");

if (!process.send || process.env.ENTRYPOINT_PROBE !== "1") {
  throw new Error("Lifecycle preload requires the isolated IPC launcher");
}

const dist = path.join(process.cwd(), "dist");
const signals = ["SIGINT", "SIGTERM"];
const reversePath = "/api/v1/geocode/reverse";
const fault = process.env.ENTRYPOINT_SHUTDOWN_FAULT;
const sensitiveSentinel = "synthetic-secret-shutdown-fault";
let dispatchEnabled = false;
let releaseUpstream;
let rejectGeocodingCleanup;
let runtimeCleanup;

function report(event, detail) {
  // Synchronous trace preserves counts even if strict rejection handling ends
  // the child immediately after a repeated signal. IPC is only for commands.
  fs.writeSync(1, `[probe] ${JSON.stringify({ event, detail })}\n`);
}

// Observe fatal errors without installing an uncaughtException or
// unhandledRejection handler that changes Node's exit behavior.
process.on("uncaughtExceptionMonitor", (error, origin) => {
  const label = error?.message === "Called end on pool more than once"
    ? "duplicate-pool-end" : "unexpected";
  fs.writeSync(2, `[probe] fatal ${origin} ${label}\n`);
});

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node's net.connect() can pass an already-normalized argument array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const endpoint = first && typeof first === "object" ? first : { port: first, host: args[1] };
  if (endpoint.host === "127.0.0.1" && Number(endpoint.port) === 55433 && !endpoint.path) {
    report("db-socket");
    return connect.apply(this, args);
  }
  report("blocked-egress");
  throw new Error("Unexpected child socket connection blocked");
};
dgram.createSocket = function () {
  report("blocked-egress");
  throw new Error("Unexpected UDP socket blocked");
};

const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, callback) {
  if (port !== 0 || this.listening) throw new Error("Unexpected listen arguments");
  if (fault) {
    const close = this.close;
    this.close = function (callback) {
      report("http-close");
      // Use the real HTTP close callback and forward its result to production.
      return close.call(this, error => {
        if (!error) report("cleanup-settled", "http-server");
        callback?.(error);
      });
    };
    wrap(this, "closeAllConnections", call => {
      report("http-connections-close");
      const result = call();
      if (fault === "http-sync") {
        report("fault-injected", fault);
        throw new Error(sensitiveSentinel);
      }
      return result;
    });
  }
  this.prependListener("request", (req, res) => {
    if (req.url?.split("?")[0] !== reversePath) return;
    const end = res.end;
    res.end = function (...args) {
      report("reverse-end", res.statusCode);
      return end.apply(this, args);
    };
  });
  this.once("listening", () => report("listening", this.address().port));
  report("listen-call");
  return listen.call(this, port, "127.0.0.1", callback);
};

globalThis.fetch = async function (url, options) {
  if (process.env.GEOCODING_PROVIDER !== "nominatim" || !(url instanceof URL) ||
      url.origin !== "https://geocoding.test.invalid" || url.pathname !== "/reverse" ||
      options?.redirect !== "error" || !options.signal || releaseUpstream) {
    report("blocked-egress");
    throw new Error("Unexpected upstream fetch blocked");
  }
  const { signal } = options;
  const onAbort = () => report("upstream-abort", signal.reason === "SHUTDOWN" ? "shutdown" : "other");
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    report("upstream-start");
    await new Promise(resolve => { releaseUpstream = resolve; });
    // Deliberately simulate a late successful response despite abort.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"display_name":"Synthetic late address"}'));
        controller.close();
      },
      cancel() { report("upstream-body-cancel"); },
    });
    report("upstream-fetch-settle");
    return new Response(body, { headers: { "Content-Type": "application/json" } });
  } finally {
    releaseUpstream = undefined;
    signal.removeEventListener("abort", onAbort);
  }
};

function wrap(target, name, observer) {
  const original = target[name];
  if (typeof original !== "function") throw new Error("Missing lifecycle observation point");
  target[name] = function (...args) {
    return observer(() => original.apply(this, args), ...args);
  };
}

function observeSettlement(promise, event) {
  void promise.then(
    () => report(event, "settled"),
    () => report(event, "rejected"),
  );
}

function observePool(pool, label) {
  report("pool-created", label);
  wrap(pool, "end", call => {
    report("pool-end", label);
    const closing = call(); // Leave the normal repeated Core end() behavior untouched.
    if (!fault) return closing;
    return closing.then(() => {
      report("cleanup-settled", `${label}-pool`);
      if (fault === "core-reject" && label === "core") {
        report("fault-injected", fault);
        throw new Error(sensitiveSentinel);
      }
    });
  });
}

function observeOtherClose(exports, name, label) {
  wrap(exports, name, call => {
    report("other-close", label);
    const cleanup = call();
    return fault ? cleanup.then(() => report("cleanup-settled", label)) : cleanup;
  });
}

function snapshot(app) {
  const routes = app.router.stack.flatMap(layer => layer.handle.stack ?? [layer]);
  const reverse = routes.filter(layer => layer.route?.path === reversePath && layer.route.methods.get);
  report("entrypoint", {
    routes: reverse.length,
    signalHandlers: signals.map(signal => process.listenerCount(signal)),
    isMain: !!process.mainModule && path.relative(path.join(dist, "server.js"), process.mainModule.filename) === "",
  });
  dispatchEnabled = true;
}

const observe = {
  "db.js"(exports) {
    observePool(exports.pool, "core");
    wrap(exports, "createGeocodingAuthPool", call => {
      const pool = call();
      observePool(pool, "geocoding");
      return pool;
    });
  },
  "geocoding-auth.js"(exports) {
    if (fault !== "geocoding-late") return;
    wrap(exports, "createGeocodingAuthResources", call => {
      const auth = call();
      wrap(auth, "close", async close => {
        await close();
        // Real auth cleanup is complete. Reject this branch of the real
        // runtime's allSettled only when the parent releases the barrier.
        await new Promise((_, reject) => {
          rejectGeocodingCleanup = () => {
            report("exit-code-before-late-rejection", process.exitCode ?? null);
            report("fault-injected", fault);
            reject(new Error(sensitiveSentinel));
          };
          report("late-cleanup-barrier");
        });
      });
      return auth;
    });
  },
  "geocoding-runtime.js"(exports) {
    wrap(exports, "createGeocodingRuntime", call => {
      report("runtime-created");
      const runtime = call();
      wrap(runtime, "close", close => {
        report("runtime-close");
        const cleanup = close();
        if (fault === "geocoding-late") runtimeCleanup = cleanup;
        return cleanup;
      });
      return runtime;
    });
    wrap(exports, "observeGeocodingCleanup", (call, cleanup) => {
      if (fault === "geocoding-late") report("observer-shared-cleanup", cleanup === runtimeCleanup);
      const promise = call();
      void promise.then(status => report("observation", status));
      return promise;
    });
  },
  "geocoding-service.js"(exports) {
    wrap(exports, "createGeocodingService", call => {
      report("service-created");
      const service = call();
      wrap(service, "close", close => {
        report("service-close");
        const promise = close();
        observeSettlement(promise, "service-close-result");
        return promise;
      });
      return service;
    });
  },
  "geocoding-provider.js"(exports) {
    wrap(exports, "createGeocodingProvider", call => {
      const config = call();
      if (config.kind === "enabled") {
        report("adapter-created");
        wrap(config.provider, "reverse", reverse => {
          const promise = reverse();
          observeSettlement(promise, "adapter-result");
          return promise;
        });
      }
      return config;
    });
  },
  "geocoding-cache.js"(exports) {
    wrap(exports, "createGeocodingCache", call => {
      const cache = call();
      wrap(cache, "write", write => {
        report("cache-write");
        return write();
      });
      return cache;
    });
  },
  "gps-broker.js"(exports) {
    observeOtherClose(exports, "closeGpsPublisher", "gps");
  },
  "tracking-cache.js"(exports) {
    observeOtherClose(exports, "closeTrackingCache", "tracking-cache");
  },
  "tracking-updates.js"(exports) {
    observeOtherClose(exports, "closeTrackingUpdates", "tracking-updates");
  },
};

const observed = new WeakSet();
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const exports = load.apply(this, arguments);
  const filename = Module._resolveFilename(request, parent, isMain);
  if (path.dirname(filename) !== dist) return exports;
  const name = path.basename(filename);
  if (observed.has(exports)) return exports;
  const observer = Object.hasOwn(observe, name) ? observe[name] : undefined;
  if (observer) observer(exports);
  if (name === "server.js") snapshot(exports.app);
  observed.add(exports);
  return exports;
};

process.on("message", message => {
  if (message === "release") {
    releaseUpstream?.();
    rejectGeocodingCleanup?.();
    rejectGeocodingCleanup = undefined;
  } else if (dispatchEnabled && signals.includes(message)) {
    report("simulated-signal", message);
    process.emit(message);
    report("signal-returned", message);
  }
});

// Waiting for IPC is controlled by the parent, which disconnects before
// measuring natural exit. Import probes disconnect immediately after snapshot.
