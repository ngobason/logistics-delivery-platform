import { createClient } from "redis";

export type MapsOperation = "tile" | "attribution" | "route";
export type MapsLimits = { tileMonthly: number; routeMonthly: number; tilePerMinute: number };
export interface MapsQuota {
  // A positive result is the number of seconds until admission is possible.
  reserve(operation: MapsOperation, actorId: string): Promise<number>;
  close(): void;
}

// Atomically check a UTC calendar-month counter and a per-user token bucket.
// Only admitted attempts increment the monthly counter, immediately before fetch.
const RESERVE = `
local monthlyLimit = tonumber(ARGV[1])
local expiry = tonumber(ARGV[2])
local rate = tonumber(ARGV[3])
local burst = tonumber(ARGV[4])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + tonumber(time[2]) / 1000
if monthlyLimit > 0 then
  if now >= expiry then return -1 end
  if tonumber(redis.call('GET', KEYS[1]) or '0') >= monthlyLimit then
    return math.max(1, math.ceil((expiry - now) / 1000))
  end
end
local bucket = redis.call('HMGET', KEYS[2], 'tokens', 'at')
local tokens = tonumber(bucket[1]) or burst
local at = tonumber(bucket[2]) or now
tokens = math.min(burst, tokens + math.max(0, now - at) * rate / 60000)
if tokens < 1 then return math.max(1, math.ceil((1 - tokens) * 60 / rate)) end
redis.call('HSET', KEYS[2], 'tokens', tokens - 1, 'at', math.max(now, at))
redis.call('PEXPIRE', KEYS[2], math.ceil(burst * 60000 / rate) + 60000)
if monthlyLimit > 0 then
  redis.call('INCR', KEYS[1])
  redis.call('PEXPIREAT', KEYS[1], expiry)
end
return 0
`;

const TIMEOUT_MS = 1000;

export function createMapsQuota(url: string | undefined, limits: MapsLimits): MapsQuota {
  const createConnection = () => createClient({
    url, disableOfflineQueue: true, commandsQueueMaxLength: 16,
    socket: { connectTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS, reconnectStrategy: false },
  }).on("error", () => undefined);
  let client: ReturnType<typeof createConnection> | undefined;
  let connecting: Promise<unknown> | undefined;
  let closed = false;
  const monthly = { tile: limits.tileMonthly, route: limits.routeMonthly, attribution: 0 };
  const perMinute = { tile: limits.tilePerMinute, route: 6, attribution: 30 };
  const burst = { tile: Math.min(30, limits.tilePerMinute), route: 2, attribution: 8 };

  return {
    async reserve(operation, actorId) {
      if (closed || !url) throw new Error("Maps quota unavailable");
      const connection = client ??= createConnection();
      if (!connection.isReady) {
        if (!connecting) {
          const timer = setTimeout(() => {
            if (connection.isOpen) connection.destroy();
          }, TIMEOUT_MS);
          connecting = connection.connect().finally(() => {
            clearTimeout(timer);
            connecting = undefined;
          });
        }
        await connecting;
      }
      if (closed) throw new Error("Maps quota unavailable");
      const date = new Date();
      const month = date.toISOString().slice(0, 7);
      const expiry = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      const timer = setTimeout(() => {
        if (connection.isOpen) connection.destroy();
      }, TIMEOUT_MS);
      try {
        const result = await connection.eval(RESERVE, {
          keys: [`maps:{admission}:monthly:${operation}:${month}`, `maps:{admission}:actor:${operation}:${actorId}`],
          arguments: [String(monthly[operation]), String(expiry), String(perMinute[operation]), String(burst[operation])],
        });
        if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
          throw new Error("Maps quota unavailable");
        }
        return result;
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      closed = true;
      if (client?.isOpen) client.destroy();
    },
  };
}
