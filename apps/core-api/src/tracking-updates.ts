import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import { EventEmitter } from "node:events";
import { GPS_EXCHANGE, rabbitUrl } from "./gps-broker";
import { trackingUpdateSchema, type LiveLocation } from "./gps-contract";
import { publishGpsConfirmed } from "./gps-publish";

export const TRACKING_ROUTING_KEY = "tracking.location.updated";

async function connectTrackingBroker() {
  const connection = await amqp.connect(rabbitUrl(), { timeout: 5000 });
  connection.on("error", () => undefined);
  try {
    const channel = await connection.createConfirmChannel();
    channel.on("error", () => undefined);
    await channel.assertExchange(GPS_EXCHANGE, "topic", { durable: true });
    return { connection, channel };
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
}

let publisher: ReturnType<typeof connectTrackingBroker> | undefined;

export async function publishTrackingUpdate(location: LiveLocation) {
  // Standalone driver positions have no shipment SSE audience.
  if (!location.shipmentId) return;
  publisher ??= connectTrackingBroker().then(value => {
    const reset = () => {
      if (publisher === active) publisher = undefined;
      void value.connection.close().catch(() => undefined);
    };
    value.connection.on("close", reset);
    value.channel.on("close", reset);
    return value;
  });
  const active = publisher;
  try {
    const { channel } = await active;
    const event = trackingUpdateSchema.parse({ eventId: location.eventId,
      eventType: "TRACKING_LOCATION_UPDATED", schemaVersion: 1,
      occurredAt: new Date().toISOString(), data: location });
    // No active viewers is normal: durable history/snapshots recover missed updates.
    // The GPS ingestion publisher still requires mandatory routing to its durable queue.
    await publishGpsConfirmed(channel, GPS_EXCHANGE, TRACKING_ROUTING_KEY,
      Buffer.from(JSON.stringify(event)), { contentType: "application/json",
        messageId: event.eventId, type: event.eventType, mandatory: false, expiration: "30000" });
  } catch (error) {
    if (publisher === active) publisher = undefined;
    void active.then(({ connection }) => connection.close()).catch(() => undefined);
    throw error;
  }
}

export class TrackingUpdateSubscriber {
  readonly updates = new EventEmitter();
  private active?: { connection: ChannelModel; channel: ConfirmChannel; queue: string };
  private connecting?: Promise<void>;
  private reconnectTimer?: NodeJS.Timeout;
  private stopped = false;
  private generation = 0;

  constructor(private readonly connectBroker = connectTrackingBroker) { this.updates.setMaxListeners(0); }

  get queueName() { return this.active?.queue; }

  async subscribe() {
    this.stopped = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.active) return;
    this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
    try { await this.connecting; }
    catch (error) { this.scheduleReconnect(); throw error; }
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.stopped) void this.subscribe().catch(() => undefined);
    }, 3000);
    this.reconnectTimer.unref();
  }

  private async connect() {
    const generation = this.generation;
    const { connection, channel } = await this.connectBroker();
    let closed = false;
    const disconnected = () => {
      if (closed) return;
      closed = true;
      if (this.active?.connection === connection) this.active = undefined;
      void connection.close().catch(() => undefined);
      if (generation === this.generation) this.scheduleReconnect();
    };
    connection.on("close", disconnected);
    channel.on("close", disconnected);
    try {
      // Each API instance gets its own queue: all SSE instances receive a copy.
      // Never compete with the durable GPS processing queue or another API instance.
      const { queue } = await channel.assertQueue("", { durable: false, exclusive: true, autoDelete: true,
        arguments: { "x-message-ttl": 30000, "x-max-length": 1000 } });
      await channel.bindQueue(queue, GPS_EXCHANGE, TRACKING_ROUTING_KEY);
      await channel.prefetch(50);
      await channel.consume(queue, message => {
        if (!message) { disconnected(); return; }
        let event: ReturnType<typeof trackingUpdateSchema.parse>;
        try { event = trackingUpdateSchema.parse(JSON.parse(message.content.toString())); }
        catch { channel.nack(message, false, false); return; }
        if (event.data.shipmentId) this.updates.emit(event.data.shipmentId, event.data);
        channel.ack(message);
      }, { noAck: false });
      if (closed || this.stopped || generation !== this.generation) throw new Error("Tracking subscription closed");
      this.active = { connection, channel, queue };
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
  }

  async close() {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const active = this.active;
    this.active = undefined;
    await active?.connection.close().catch(() => undefined);
    await this.connecting?.catch(() => undefined);
  }
}

const subscriber = new TrackingUpdateSubscriber();
export const updates = subscriber.updates;
export const subscribeUpdates = () => subscriber.subscribe();

export async function closeTrackingUpdates() {
  const active = publisher;
  publisher = undefined;
  await Promise.all([subscriber.close(), active?.then(({ connection }) => connection.close()).catch(() => undefined)]);
}
