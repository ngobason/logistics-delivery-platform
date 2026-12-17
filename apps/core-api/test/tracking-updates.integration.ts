import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ChannelModel } from "amqplib";
import type { LiveLocation } from "../src/gps-contract";
import { gpsTestEnv } from "./gps-test-env";
import { etaBroker } from "./helpers/eta-shadow-probe";

Object.assign(process.env, gpsTestEnv);
if (etaBroker) process.env.RABBITMQ_URL = etaBroker;
const { TrackingUpdateSubscriber, publishTrackingUpdate, closeTrackingUpdates, TRACKING_ROUTING_KEY }
  = require("../src/tracking-updates") as typeof import("../src/tracking-updates");
const { connectGpsBroker, GPS_EXCHANGE, GPS_QUEUE, GPS_ROUTING_KEY }
  = require("../src/gps-broker") as typeof import("../src/gps-broker");

async function eventually(check: () => boolean, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (check()) return; await delay(30); }
  throw new Error("Tracking update did not arrive before timeout");
}

test("RabbitMQ tracking broadcasts to independent API queues and recovers a disconnected subscriber", { timeout: 30_000 }, async t => {
  let firstConnection: ChannelModel | undefined;
  const first = new TrackingUpdateSubscriber(async () => {
    const broker = await connectGpsBroker();
    firstConnection = broker.connection;
    return broker;
  });
  const second = new TrackingUpdateSubscriber();
  const broker = await connectGpsBroker();
  t.after(async () => {
    await Promise.all([first.close(), second.close(), closeTrackingUpdates()]);
    await broker.connection.close();
  });
  // Publishing with no SSE instances must not fail GPS processing.
  const shipmentId = randomUUID();
  const point: LiveLocation = { eventId: randomUUID(), shipmentId, driverId: randomUUID(),
    latitude: 21, longitude: 105, sequenceNumber: 1,
    recordedAt: new Date().toISOString(), receivedAt: new Date().toISOString() };
  await publishTrackingUpdate(point);
  const firstSeen: LiveLocation[] = [], secondSeen: LiveLocation[] = [];
  first.updates.on(shipmentId, (location: LiveLocation) => firstSeen.push(location));
  second.updates.on(shipmentId, (location: LiveLocation) => secondSeen.push(location));
  await Promise.all([first.subscribe(), first.subscribe(), second.subscribe()]);
  assert.ok(first.queueName);
  assert.ok(second.queueName);
  assert.notEqual(first.queueName, second.queueName);
  assert.notEqual(first.queueName, GPS_QUEUE);
  assert.notEqual(second.queueName, GPS_QUEUE);

  // Malformed data and wrong schemas cannot reach shipment SSE.
  for (const value of ["not json", JSON.stringify({ eventType: "TRACKING_LOCATION_UPDATED", data: point }),
    JSON.stringify({ eventId: randomUUID(), eventType: "TRACKING_LOCATION_UPDATED", schemaVersion: 1,
      occurredAt: new Date().toISOString(), data: point })]) {
    broker.channel.publish(GPS_EXCHANGE, TRACKING_ROUTING_KEY, Buffer.from(value));
  }
  const isolatedQueue = await broker.channel.assertQueue("", { exclusive: true });
  await broker.channel.bindQueue(isolatedQueue.queue, GPS_EXCHANGE, GPS_ROUTING_KEY);
  await broker.channel.waitForConfirms();
  await publishTrackingUpdate(point);
  await eventually(() => firstSeen.length === 1 && secondSeen.length === 1);
  assert.deepEqual(firstSeen[0], point);
  assert.deepEqual(secondSeen[0], point);
  assert.equal((await broker.channel.checkQueue(isolatedQueue.queue)).messageCount, 0,
    "tracking updates must not enter GPS ingestion queues");
  await broker.channel.deleteQueue(isolatedQueue.queue);

  const originalQueue = first.queueName;
  await firstConnection!.close();
  await eventually(() => Boolean(first.queueName && first.queueName !== originalQueue));
  const newer = { ...point, eventId: randomUUID(), sequenceNumber: 2 };
  await publishTrackingUpdate(newer);
  await eventually(() => firstSeen.length === 2 && secondSeen.length === 2);
  assert.equal(firstSeen[1].eventId, newer.eventId);
  assert.equal(secondSeen[1].eventId, newer.eventId);

  await first.close();
  await delay(3200);
  assert.equal(first.queueName, undefined, "shutdown must cancel background reconnection");
});
