import { GridLayer, type Coords, type DoneCallback, type Map as LeafletMap, type TileEvent } from "leaflet";
import type { ProtectedFetch } from "./auth-session";

type TileJob = {
  image: HTMLImageElement;
  coords: Coords;
  done: DoneCallback;
  controller: AbortController;
};

class AzureTiles extends GridLayer {
  private readonly jobs = new Map<HTMLImageElement, TileJob>();
  private waiting: TileJob[] = [];
  private running = 0;
  private retryAt = 0;
  private readonly apiFetch: ProtectedFetch;
  private readonly headers: Headers;
  private readonly unavailable: (value: boolean) => void;

  constructor(apiFetch: ProtectedFetch, headers: Headers, unavailable: (value: boolean) => void) {
    super({ tileSize: 256, maxZoom: 18, noWrap: true, updateWhenIdle: true, keepBuffer: 1 });
    this.apiFetch = apiFetch;
    this.headers = headers;
    this.unavailable = unavailable;
    this.on("tileunload", (event: TileEvent) => this.cancel(event.tile as HTMLImageElement));
  }

  protected createTile(coords: Coords, done: DoneCallback): HTMLElement {
    const image = document.createElement("img");
    image.alt = "";
    image.setAttribute("role", "presentation");
    if (this.jobs.size >= 128) {
      queueMicrotask(() => {
        if (this.getContainer()?.contains(image)) {
          this.unavailable(true);
          done(new Error("Map tile limit"), image);
        }
      });
      return image;
    }
    const job: TileJob = { image, coords, done, controller: new AbortController() };
    this.jobs.set(image, job);
    this.waiting.push(job);
    queueMicrotask(() => this.pump());
    return image;
  }

  private cancel(image: HTMLImageElement) {
    const job = this.jobs.get(image);
    if (!job) return;
    job.controller.abort();
    this.jobs.delete(image);
    this.waiting = this.waiting.filter(queued => queued !== job);
  }

  cancelAll() {
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
    this.waiting = [];
  }

  get rateLimited() {
    return Date.now() < this.retryAt;
  }

  private pump() {
    while (this.running < 3 && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.running++;
      void this.load(job).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async load({ image, coords, done, controller }: TileJob) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    let objectUrl: string | undefined;
    let detach = () => {};
    try {
      signal.throwIfAborted();
      if (this.rateLimited) throw new Error("Map tile rate limited");
      const response = await this.apiFetch(`/api/v1/maps/tiles/${coords.z}/${coords.x}/${coords.y}`, {
        headers: this.headers, signal, redirect: "error", cache: "no-store",
      });
      signal.throwIfAborted();
      if (response.status === 429) {
        const retryAfter = response.headers.get("Retry-After");
        const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 1;
        this.retryAt = Math.max(this.retryAt, Date.now() + (Number.isSafeInteger(seconds) ? Math.max(1, seconds) : 1) * 1000);
      }
      if (!response.ok || response.headers.get("content-type") !== "image/png") throw new Error("Map tile unavailable");
      const blob = await response.blob();
      signal.throwIfAborted();
      if (!blob.size || blob.size > 512 * 1024) throw new Error("Invalid map tile");
      objectUrl = URL.createObjectURL(blob);
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        detach = () => signal.removeEventListener("abort", abort);
        image.onload = () => resolve();
        image.onerror = () => reject(new Error("Invalid map image"));
        image.src = objectUrl!;
      });
      signal.throwIfAborted();
      done(undefined, image);
    } catch {
      if (!controller.signal.aborted) {
        this.unavailable(true);
        done(new Error("Map tile unavailable"), image);
      }
    } finally {
      detach();
      image.onload = null;
      image.onerror = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      this.jobs.delete(image);
    }
  }
}

function viewport(map: LeafletMap) {
  const bounds = map.getBounds();
  // Expand across the antimeridian or world edge so attribution covers all visible road data.
  const wholeWorld = bounds.getWest() < -180 || bounds.getEast() > 180;
  const outward = (value: number, direction: "floor" | "ceil") => String(Math[direction](value * 1e6) / 1e6);
  const west = wholeWorld ? "-180" : outward(bounds.getWest(), "floor");
  const east = wholeWorld ? "180" : outward(bounds.getEast(), "ceil");
  const south = outward(Math.max(-90, bounds.getSouth()), "floor");
  const north = outward(Math.min(90, bounds.getNorth()), "ceil");
  if (Number(west) >= Number(east) || Number(south) >= Number(north)) return null;
  return new URLSearchParams({ zoom: String(map.getZoom()), west, south, east, north }).toString();
}

function attributionText(value: unknown) {
  const entries = (value as { copyrights?: unknown } | null)?.copyrights;
  if (!Array.isArray(entries) || !entries.length || entries.length > 32 ||
      !entries.every(entry => typeof entry === "string" && entry.length <= 1024)) throw new Error("Invalid attribution");
  // Azure returns HTML fragments. A detached template is inert; only its text is displayed.
  const template = document.createElement("template");
  const text = entries.map(entry => {
    template.innerHTML = entry;
    return template.content.textContent?.trim();
  });
  if (text.some(entry => !entry)) throw new Error("Invalid attribution");
  const safe = document.createElement("span");
  safe.textContent = text.join(" · ");
  return safe.innerHTML;
}

export function mountAzureMapLayer(map: LeafletMap, apiFetch: ProtectedFetch, token: string,
  unavailable: (value: boolean) => void) {
  const headers = new Headers({ Authorization: `Bearer ${token.trim()}` });
  const tiles = new AzureTiles(apiFetch, headers, unavailable);
  let attribution: string | undefined;
  let attributedViewport: string | undefined;
  let pendingViewport: string | undefined;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function cancelPending() {
    clearTimeout(timer);
    controller?.abort();
    pendingViewport = undefined;
  }

  function removeTiles() {
    if (map.hasLayer(tiles)) map.removeLayer(tiles);
    tiles.cancelAll();
    if (attribution) map.attributionControl.removeAttribution(attribution);
    attributedViewport = attribution = undefined;
  }

  function hideDuringMove() {
    cancelPending();
    tiles.setOpacity(0);
  }

  function refresh() {
    if (disposed) return;
    const key = viewport(map);
    if (!key || !map.attributionControl) {
      cancelPending();
      removeTiles();
      unavailable(true);
      return;
    }
    if (key === attributedViewport) {
      cancelPending();
      tiles.setOpacity(1);
      return;
    }
    if (key === pendingViewport) return;
    hideDuringMove();
    pendingViewport = key;
    const attempt = new AbortController();
    controller = attempt;
    timer = setTimeout(async () => {
      const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(8000)]);
      try {
        const response = await apiFetch(`/api/v1/maps/attribution?${key}`, { headers, signal, cache: "no-store", redirect: "error" });
        if (!response.ok) throw new Error("Map attribution unavailable");
        const next = attributionText(await response.json());
        signal.throwIfAborted();
        if (attribution) map.attributionControl.removeAttribution(attribution);
        map.attributionControl.addAttribution(next);
        attribution = next;
        attributedViewport = key;
        unavailable(tiles.rateLimited);
        if (!map.hasLayer(tiles)) map.addLayer(tiles);
        tiles.setOpacity(1);
      } catch {
        if (!attempt.signal.aborted) {
          removeTiles();
          unavailable(true);
        }
      } finally {
        if (controller === attempt) pendingViewport = undefined;
      }
    }, 100);
  }

  map.on("movestart zoomstart", hideDuringMove);
  map.on("moveend zoomend resize", refresh);
  refresh();
  return () => {
    disposed = true;
    map.off("movestart zoomstart", hideDuringMove);
    map.off("moveend zoomend resize", refresh);
    cancelPending();
    removeTiles();
  };
}
