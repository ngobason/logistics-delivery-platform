import type { Coordinates } from "./geocoding-provider";

const CAPACITY = 1000;
const TTL_MS = 900_000;

export function isGeocodingAddress(address: unknown): address is string {
  return typeof address === "string" && address.length > 0 && address.length <= 1024 && address.trim() === address;
}

export function createGeocodingCache(providerId: string, language: string) {
  const entries = new Map<string, { address: string; expiresAt: number }>();
  const keyOf = ({ lat, lon }: Coordinates) => JSON.stringify([providerId, language, lat, lon]);

  return {
    read(coordinates: Coordinates, now: number): string | undefined {
      const key = keyOf(coordinates);
      const entry = entries.get(key);
      if (!entry) return undefined;

      entries.delete(key);
      if (now >= entry.expiresAt) return undefined;
      entries.set(key, entry);
      return entry.address;
    },

    write(coordinates: Coordinates, address: string, now: number): boolean {
      if (!isGeocodingAddress(address)) return false;

      for (const [key, entry] of entries) {
        if (now >= entry.expiresAt) entries.delete(key);
      }
      const key = keyOf(coordinates);
      entries.delete(key);
      if (entries.size >= CAPACITY) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(key, { address, expiresAt: now + TTL_MS });
      return true;
    },

    clear() {
      entries.clear();
    },
  };
}
