import { Router } from "express";

export const geocodingRouter = Router();

const cache = new Map<string, string>();

let lastRequestAt = 0;
let requestQueue: Promise<unknown> = Promise.resolve();

geocodingRouter.get("/api/v1/geocode/reverse", async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    res.status(400).json({
      message: "Tọa độ không hợp lệ.",
    });
    return;
  }

  const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  const cachedAddress = cache.get(cacheKey);

  if (cachedAddress) {
    res.json({ address: cachedAddress });
    return;
  }

  const lookup = async () => {
    const wait = Math.max(
      0,
      1100 - (Date.now() - lastRequestAt)
    );

    if (wait > 0) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }

    lastRequestAt = Date.now();

    const url = new URL(
      "https://nominatim.openstreetmap.org/reverse"
    );

    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("lat", String(lat));
    url.searchParams.set("lon", String(lon));

    const response = await fetch(url, {
      headers: {
        "User-Agent":
          "LogisticsDeliveryPlatform/1.0 (coursework project)",
        "Accept-Language": "vi",
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`Geocoding service returned ${response.status}`);
    }

    const data = (await response.json()) as {
      display_name?: string;
    };

    if (!data.display_name) {
      throw new Error("Không tìm thấy địa chỉ.");
    }

    cache.set(cacheKey, data.display_name);

    return data.display_name;
  };

  const task = requestQueue.then(lookup, lookup);
  requestQueue = task.then(
    () => undefined,
    () => undefined
  );

  try {
    const address = await task;
    res.json({ address });
  } catch (error) {
    console.error("Reverse geocoding failed:", error);

    res.status(502).json({
      message: "Không thể tra địa chỉ từ vị trí này.",
    });
  }
});