import { createHmac } from "node:crypto";
import { createClient } from "redis";

const WINDOW_MS = 900_000;
const TIMEOUT_MS = 1_000;
// Check the IP budget first so a blocked IP cannot allocate more account keys.
const ADMIT = `
local function take(key, limit)
  local count = tonumber(redis.call('GET', key) or '0')
  if count >= limit then return math.max(1, redis.call('PTTL', key)) end
  if count == 0 then redis.call('SET', key, 1, 'PX', ARGV[1])
  else redis.call('INCR', key) end
  return 0
end
local ip = take(KEYS[1], 30)
if ip > 0 then
  if tonumber(redis.call('GET', KEYS[2]) or '0') >= 5 then return math.max(ip, redis.call('PTTL', KEYS[2])) end
  return ip
end
return take(KEYS[2], 5)
`;

export function createLoginLimiter(url: string | undefined, prefix = "auth:login:{admission}") {
  const createConnection = () => createClient({
    url, disableOfflineQueue: true, commandsQueueMaxLength: 64,
    socket: { connectTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS, reconnectStrategy: false },
  }).on("error", () => undefined);
  let client: ReturnType<typeof createConnection> | undefined;
  let connecting: Promise<unknown> | undefined;
  let closed = false;

  return {
    async admit(email: string, ip: string, secret: string): Promise<number> {
      if (closed || !url) throw new Error("Login Redis unavailable");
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
      const account = createHmac("sha256", secret).update("login-account\0").update(email.toLowerCase()).digest("hex");
      const timer = setTimeout(() => {
        // Destroy the socket to also release commands already sent to Redis.
        if (connection.isOpen) connection.destroy();
      }, TIMEOUT_MS);
      try {
        const delay = await connection.eval(ADMIT, {
          keys: [`${prefix}:ip:${ip}`, `${prefix}:account:${account}`], arguments: [String(WINDOW_MS)],
        });
        if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) throw new Error("Invalid login limiter reply");
        return Math.ceil(delay / 1000);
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
