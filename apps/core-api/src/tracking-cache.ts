import { createClient } from "redis";
import { EventEmitter } from "node:events";
import type { LiveLocation } from "./gps-contract";

export const TRACKING_CHANNEL = "tracking:updates";
export const updates = new EventEmitter();
updates.setMaxListeners(0);
export const redis = createClient({
  url: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  disableOfflineQueue: true,
  socket: { connectTimeout: 3000, reconnectStrategy: false },
});
redis.on("error", () => undefined);
let connecting: Promise<unknown> | undefined;
export async function connectRedis() {
  if (redis.isReady) return;
  connecting ??= redis.connect().finally(() => { connecting = undefined; });
  await connecting;
}

// Compare + update + publish in one Lua call, so concurrent workers cannot let
// an offline point overwrite current state or emit an older marker afterwards.
export const PROJECT_LOCATION = `
local time = tonumber(redis.call('HGET', KEYS[1], 'time') or '-1')
local seq = tonumber(redis.call('HGET', KEYS[1], 'seq') or '-1')
local incomingTime = tonumber(ARGV[1])
local incomingSeq = tonumber(ARGV[2])
if incomingTime < time or (incomingTime == time and incomingSeq <= seq) then return 0 end
redis.call('HSET', KEYS[1], 'time', ARGV[1], 'seq', ARGV[2], 'payload', ARGV[3])
redis.call('EXPIRE', KEYS[1], 300)
if math.abs(tonumber(ARGV[5])) <= 85.05112878 then
  redis.call('GEOADD', KEYS[2], ARGV[4], ARGV[5], ARGV[6])
else
  redis.call('ZREM', KEYS[2], ARGV[6])
end
redis.call('ZADD', KEYS[3], ARGV[1], ARGV[6])
redis.call('PUBLISH', ARGV[7], ARGV[3])
return 1`;

export async function projectLocation(location: LiveLocation) {
  await connectRedis();
  await redis.eval(PROJECT_LOCATION, {
    keys: [`tracking:driver:${location.driverId}`, "drivers:active_locations", "drivers:location_times"],
    arguments: [String(Date.parse(location.recordedAt)), String(location.sequenceNumber),
      JSON.stringify(location), String(location.longitude), String(location.latitude), location.driverId, TRACKING_CHANNEL],
  });
}

let subscriber: typeof redis | undefined;
let subscribing: Promise<void> | undefined;
export async function subscribeUpdates() {
  if (subscriber?.isReady) return;
  subscribing ??= (async () => {
    const client = redis.duplicate({ socket: { reconnectStrategy: retries => Math.min(3000, 500 * (retries + 1)) } });
    subscriber = client;
    client.on("error", () => undefined);
    try {
      await client.connect();
      await client.subscribe(TRACKING_CHANNEL, value => {
        try {
          const point = JSON.parse(value) as LiveLocation;
          if (point.shipmentId) updates.emit(point.shipmentId, point);
        } catch { /* Invalid pub/sub data does not terminate open streams. */ }
      });
    } catch (error) {
      client.destroy();
      subscriber = undefined;
      throw error;
    }
  })().finally(() => { subscribing = undefined; });
  // Initial Redis outage must not leave an HTTP request hanging indefinitely.
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([subscribing, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Tracking subscription unavailable")), 3500);
    })]);
  } finally { clearTimeout(timer); }
}

export async function closeTrackingCache() {
  if (subscriber?.isOpen) subscriber.destroy();
  if (redis.isOpen) redis.destroy();
}
