import { createClient } from "redis";
import type { LiveLocation } from "./gps-contract";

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

// Compare and update atomically; RabbitMQ carries live tracking updates.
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
return 1`;

export async function projectLocation(location: LiveLocation) {
  await connectRedis();
  await redis.eval(PROJECT_LOCATION, {
    keys: [`tracking:driver:${location.driverId}`, "drivers:active_locations", "drivers:location_times"],
    arguments: [String(Date.parse(location.recordedAt)), String(location.sequenceNumber),
      JSON.stringify(location), String(location.longitude), String(location.latitude), location.driverId],
  });
}

export async function closeTrackingCache() {
  if (redis.isOpen) redis.destroy();
}
