import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ConfirmChannel, Options } from "amqplib";
import { pool } from "../src/db";
import {
  Broker,
  BrokerPublishError,
  calculateBackoffMs,
  getPublisherConfig,
  getRabbitUrl,
  publishBatch,
  publishWithConfirm,
  runPublisher,
} from "../src/outbox-publisher";

const message = {
  id: "outbox-id",
  event_type: "SHIPMENT_CREATED",
  routing_key: "shipment.created",
  retry_count: 0,
  payload: {
    eventId: "event-id",
    eventType: "SHIPMENT_CREATED",
    schemaVersion: 1,
    shipmentId: "shipment-id",
    shipmentVersion: 0,
    occurredAt: "2026-11-12T00:00:00.000Z",
    data: {},
  },
};

const config = {
  batchSize: 10,
  maxRetries: 5,
  baseBackoffMs: 1000,
  maxBackoffMs: 5000,
  pollIntervalMs: 1000,
  publishTimeoutMs: 20,
};

function fakeChannel(
  publish: ConfirmChannel["publish"]
): ConfirmChannel {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    publish,
    removeListener: emitter.removeListener.bind(emitter),
    on: emitter.on.bind(emitter),
  }) as unknown as ConfirmChannel;
}

function fakeDb(
  rows: typeof message[],
  options: { failQuery?: boolean } = {}
) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (options.failQuery && sql === "COMMIT") {
        throw new Error("database unavailable");
      }
      if (sql.includes("SELECT id")) return { rows, rowCount: rows.length };
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  return { db: { connect: async () => client }, calls };
}

test("uses bounded exponential retry backoff", () => {
  assert.equal(calculateBackoffMs(1, 1000, 5000), 1000);
  assert.equal(calculateBackoffMs(3, 1000, 5000), 4000);
  assert.equal(calculateBackoffMs(8, 1000, 5000), 5000);
});

test("rejects invalid publisher configuration", () => {
  assert.throws(
    () => getPublisherConfig({ OUTBOX_BATCH_SIZE: "0" }),
    /OUTBOX_BATCH_SIZE must be a positive integer/
  );
});

test("builds an AMQP URL for the default and custom virtual host", () => {
  const env = {
    RABBITMQ_USER: "user@example",
    RABBITMQ_PASSWORD: "p@ss/word",
    RABBITMQ_HOST: "rabbit",
    RABBITMQ_PORT: "5672",
  };
  assert.equal(getRabbitUrl(env), "amqp://user%40example:p%40ss%2Fword@rabbit:5672/");
  assert.equal(
    getRabbitUrl({ ...env, RABBITMQ_VHOST: "tenant/events" }),
    "amqp://user%40example:p%40ss%2Fword@rabbit:5672/tenant%2Fevents"
  );
});

test("publishes persistent JSON and resolves after broker confirm", async () => {
  let options: Options.Publish | undefined;
  const channel = fakeChannel((_exchange, _key, _body, publishOptions, callback) => {
    options = publishOptions;
    callback?.(null, {});
    return true;
  });
  await publishWithConfirm(channel, message, 100);
  assert.equal(options?.persistent, true);
  assert.equal(options?.mandatory, true);
  assert.equal(options?.messageId, "event-id");
});

test("rejects a returned message even when confirm succeeds", async () => {
  const channel = fakeChannel((_exchange, _key, _body, _options, callback) => {
    queueMicrotask(() => {
      channel.emit("return", { properties: { messageId: "event-id" } });
      callback?.(null, {});
    });
    return true;
  });
  await assert.rejects(
    publishWithConfirm(channel, message, 100),
    /no matching binding/
  );
});

test("surfaces broker publish errors", async () => {
  const channel = fakeChannel((_exchange, _key, _body, _options, callback) => {
    callback?.(new Error("broker unavailable"), {});
    return true;
  });
  await assert.rejects(
    publishWithConfirm(channel, message, 100),
    (error: unknown) =>
      error instanceof BrokerPublishError &&
      error.cause instanceof Error &&
      error.cause.message === "broker unavailable"
  );
});

test("rejects a confirm timeout as a broker error", async () => {
  const channel = fakeChannel(() => true);
  await assert.rejects(
    publishWithConfirm(channel, message, 1),
    (error: unknown) =>
      error instanceof BrokerPublishError &&
      error.message.includes("confirm timed out")
  );
});

test("rejects when the channel closes before confirm", async () => {
  const channel = fakeChannel(() => {
    queueMicrotask(() => channel.emit("close"));
    return true;
  });
  await assert.rejects(
    publishWithConfirm(channel, message, 100),
    /channel closed before confirm/
  );
});

test("discards a closed channel and reconnects on the next cycle", async () => {
  let connectionCount = 0;
  let closedConnections = 0;
  const channels: Array<EventEmitter & { close: () => Promise<void> }> = [];
  const connectFn = async () => {
    connectionCount += 1;
    const connection = new EventEmitter();
    const channel = Object.assign(new EventEmitter(), {
      assertExchange: async () => undefined,
      assertQueue: async () => undefined,
      bindQueue: async () => undefined,
      close: async () => undefined,
    });
    channels.push(channel);
    return Object.assign(connection, {
      createConfirmChannel: async () => channel,
      close: async () => {
        closedConnections += 1;
      },
    }) as never;
  };
  const broker = new Broker(connectFn, () => "amqp://unit-test.invalid");
  const first = await broker.connect();
  channels[0].emit("close");
  await Promise.resolve();
  assert.equal(closedConnections, 1);
  const second = await broker.connect();
  assert.notEqual(first, second);
  assert.equal(connectionCount, 2);
  await broker.close();
});

test("validates the envelope event type against the outbox row", async () => {
  await assert.rejects(
    publishWithConfirm(
      fakeChannel(() => true),
      { ...message, event_type: "DRIVER_ASSIGNED" },
      100
    ),
    /valid event envelope/
  );
});

test("confirms a message, updates PUBLISHED, and commits with exact parameters", async () => {
  let selected = false;
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT id")) {
        if (selected) return { rows: [], rowCount: 0 };
        selected = true;
        return { rows: [message], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const db = { connect: async () => client };
  const channel = fakeChannel((_exchange, _key, _body, _options, callback) => {
    callback?.(null, {});
    return true;
  });
  assert.equal(await publishBatch(db as never, channel, config), 1);
  const update = calls.find((call) => call.sql.includes("status = 'PUBLISHED'"));
  assert.deepEqual(update?.params, ["outbox-id"]);
  assert.equal(calls.at(-1)?.sql, "COMMIT");
});

test("records retry for a broker error and releases the transaction", async () => {
  const { db, calls } = fakeDb([message]);
  const channel = fakeChannel((_exchange, _key, _body, _options, callback) => {
    callback?.(new Error("connection lost"), {});
    return true;
  });
  await assert.rejects(
    publishBatch(db as never, channel, config),
    /negatively confirmed/
  );
  assert.equal(calls.some((call) => call.sql.includes("retry_count =")), true);
  assert.equal(calls.some((call) => call.sql === "COMMIT"), true);
});

test("rolls back when a database operation fails", async () => {
  const { db, calls } = fakeDb([], { failQuery: true });
  await assert.rejects(
    publishBatch(db as never, fakeChannel(() => true), config),
    /database unavailable/
  );
  assert.equal(calls.at(-1)?.sql, "ROLLBACK");
});

test("keeps a failed message pending and schedules its next retry", async () => {
  const queries: string[] = [];
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes("SELECT id")) return { rows: [message], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const channel = fakeChannel((_exchange, _key, _body, _options, callback) => {
    callback?.(new Error("broker unavailable"), {});
    return true;
  });
  await assert.rejects(
    publishBatch(
      { connect: async () => client } as never,
      channel,
      config
    ),
    /negatively confirmed/
  );
  assert.equal(queries.some((query) => query.includes("retry_count =")), true);
});

test("marks invalid data failed without publishing it", async () => {
  const invalidMessage = {
    ...message,
    payload: { ...message.payload, eventType: "DRIVER_ASSIGNED" },
  };
  const { db, calls } = fakeDb([invalidMessage]);
  let published = false;
  const channel = fakeChannel(() => {
    published = true;
    return true;
  });
  await publishBatch(db as never, channel, config);
  const failure = calls.find((call) => call.sql.includes("status = 'FAILED'"));
  assert.equal(published, false);
  assert.deepEqual(failure?.params?.slice(0, 2), ["outbox-id", "Outbox outbox-id payload is not a valid event envelope"]);
  assert.equal(calls.at(-1)?.sql, "COMMIT");
});

test("marks a message failed after the configured retry limit for invalid data", async () => {
  const invalidMessage = {
    ...message,
    retry_count: 4,
    payload: { ...message.payload, eventType: "DRIVER_ASSIGNED" },
  };
  const { db, calls } = fakeDb([invalidMessage]);
  await publishBatch(db as never, fakeChannel(() => true), config);
  const failure = calls.find((call) => call.sql.includes("status = 'FAILED'"));
  assert.deepEqual(failure?.params?.slice(0, 2), ["outbox-id", "Outbox outbox-id payload is not a valid event envelope"]);
});

test("commits A as PUBLISHED, retries only B, and leaves later messages untouched", async () => {
  const second = { ...message, id: "outbox-b" };
  let selection = 0;
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT id")) {
        selection += 1;
        if (selection === 1) return { rows: [message], rowCount: 1 };
        if (selection === 2) return { rows: [second], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  let publishes = 0;
  const channel = fakeChannel((_exchange, _key, _body, _options, callback) => {
    publishes += 1;
    callback?.(publishes === 1 ? null : new Error("broker unavailable"), {});
    return true;
  });
  await assert.rejects(
    publishBatch({ connect: async () => client } as never, channel, config),
    /negatively confirmed/
  );
  const published = calls.find((call) => call.sql.includes("status = 'PUBLISHED'"));
  const retry = calls.find((call) => call.sql.includes("retry_count ="));
  assert.deepEqual(published?.params, ["outbox-id"]);
  assert.deepEqual(retry?.params?.slice(0, 2), ["outbox-b", 1]);
  assert.equal(publishes, 2);
  assert.equal(calls.filter((call) => call.sql.includes("SELECT id")).length, 2);
});

test("uses one released DB client on Broker failure, compatible with Pool max=1", async () => {
  let activeClients = 0;
  let maxActiveClients = 0;
  let released = 0;
  const client = {
    query: async (sql: string) => {
      if (sql.includes("SELECT id")) return { rows: [message], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release: () => {
      activeClients -= 1;
      released += 1;
    },
  };
  const db = {
    connect: async () => {
      activeClients += 1;
      maxActiveClients = Math.max(maxActiveClients, activeClients);
      return client;
    },
  };
  await assert.rejects(
    publishBatch(
      db as never,
      fakeChannel((_exchange, _key, _body, _options, callback) => {
        callback?.(new Error("connection lost"), {});
        return true;
      }),
      config
    ),
    /negatively confirmed/
  );
  assert.equal(maxActiveClients, 1);
  assert.equal(activeClients, 0);
  assert.equal(released, 1);
});

test("redelivers after DB rollback with the original eventId", async () => {
  let selectionCount = 0;
  let failUpdate = true;
  const publishedEventIds: string[] = [];
  const client = {
    query: async (sql: string) => {
      if (sql.includes("SELECT id")) {
        selectionCount += 1;
        return selectionCount <= 2
          ? { rows: [message], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("status = 'PUBLISHED'") && failUpdate) {
        failUpdate = false;
        throw new Error("database unavailable");
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const channel = fakeChannel((_exchange, _key, body, _options, callback) => {
    publishedEventIds.push(JSON.parse(body.toString()).eventId);
    callback?.(null, {});
    return true;
  });
  await assert.rejects(
    publishBatch({ connect: async () => client } as never, channel, config),
    /database unavailable/
  );
  await publishBatch({ connect: async () => client } as never, channel, config);
  assert.deepEqual(publishedEventIds, ["event-id", "event-id"]);
});

test("publisher cycle errors report only the fixed diagnostic", { timeout: 5000 }, async t => {
  const priorListeners = new Set(process.listeners("SIGTERM"));
  const diagnostic = t.mock.method(console, "error", () => {
    const stop = process.listeners("SIGTERM").find(listener => !priorListeners.has(listener));
    assert.ok(stop, "Expected the publisher shutdown handler");
    stop("SIGTERM");
  });
  t.mock.method(Broker.prototype, "connect", async () => fakeChannel(() => true));
  const end = t.mock.method(pool, "end", async () => {});
  const db = { connect: async () => {
    throw Object.assign(new Error("synthetic-private-database-message"), { detail: "synthetic-rejected-row" });
  } };
  await runPublisher(db, config);
  assert.equal(diagnostic.mock.callCount(), 1);
  const args = diagnostic.mock.calls[0].arguments as unknown[];
  assert.ok(args.length === 1 && args[0] === "Outbox publisher cycle failed", "Unsafe publisher diagnostic");
  assert.equal(end.mock.callCount(), 1);
  assert.deepEqual(process.listeners("SIGTERM"), [...priorListeners]);
});
