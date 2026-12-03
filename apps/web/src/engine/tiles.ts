import { mmgisTileUrlFor } from '@eio/core';
import { GIBS_LAYER, gibsTileUrl, isGibsTile } from '../lib/earth-detail';
import { LimitedError, type Limiter } from './net/limiter';
import { guardedFetch } from './net/guarded-fetch';
import type { KvStore } from './store';

/**
 * Image tiles of the close-up layers (Earth: NASA GIBS Blue Marble; Mars rover maps: NASA MMGIS) kept in the engine's blob store,
 * the one place the app keeps downloaded data. GIBS answers `Cache-Control: no-store` (measured 2026-12-03), so the browser's own
 * HTTP cache keeps nothing; MMGIS sends no cache header at all. Rows are `gibs-tile:v1:<layer>/<z>/<x>/<y>` and
 * `mmgis-tile:v1:<mission>/<layer>/<z>/<x>/<y>` (the bytes exactly as sent: JPEG or PNG). The two maps are static composites
 * (Blue Marble is one 2004 mosaic, the MMGIS mosaics date from 2020), so a row stays fresh for `TILE_TTL_MS`; a stale row is still
 * served when the network is unreachable, the source blocks us or the browser is offline.
 *
 * Each source has a size cap (`trimBlobs`: the least recently used rows go first, down to 90 % of the cap), checked every
 * `TRIM_EVERY` writes. The scene asks for tiles one at a time through the `tile` Api method; `TileService` limits itself to
 * `CONCURRENCY` downloads at once (the old server route did the same) and every download passes the request limiter.
 */

/**
 * `gen` is the page's window generation: when a request with a higher generation of a kind arrives, the requests of lower ones that
 * still wait for a download slot are dropped (`TileSuperseded`), so the newest window is fetched first. Not part of the tile's identity.
 */
export type TileRef =
  | { kind: 'gibs'; z: number; x: number; y: number; gen?: number }
  | { kind: 'mmgis'; mission: string; layer: string; z: number; x: number; y: number; gen?: number };

export interface TileData {
  bytes: Uint8Array;
  /** `image/jpeg` (GIBS) or `image/png` (MMGIS) */
  type: string;
}

export const GIBS_TILE_PREFIX = 'gibs-tile:v1:';
export const MMGIS_TILE_PREFIX = 'mmgis-tile:v1:';
/** blob store cap per source, bytes (the old server cache was 400 MB in all) */
export const TILE_CAPS: Record<'gibs' | 'mmgis', number> = { gibs: 300_000_000, mmgis: 100_000_000 };
/** a stored tile is fresh this long (the maps are static); after it the network is asked again and the old row serves as a fallback */
export const TILE_TTL_MS = 30 * 86_400_000;
export const CONCURRENCY = 4;
export const TRIM_EVERY = 32;
/** a tile the source has no file for (HTTP 403 or 404; the S3 host answers 403 for a missing key) is not asked for again this long */
export const MISS_TTL_MS = 7 * 86_400_000;
export const MISS_PREFIX = 'tile-miss:v1:';
/**
 * The time budget of one `tile` call, from the page's side: a download waits at most `QUEUE_WAIT_MS` for a slot, at most the limiter's
 * `maxWaitMs` for its spacing gap (5 s, `limits.ts`) and `FETCH_TIMEOUT_MS` for the answer; `data-link.ts` allows the RPC more than the sum.
 */
export const QUEUE_WAIT_MS = 15_000;
export const FETCH_TIMEOUT_MS = 20_000;
export const LIMITER_WAIT_MS = 5_000;

/** No file at the source for this tile (remembered, not re-asked). */
export class TileMiss extends Error {
  constructor(status: number) {
    super(`no such tile (HTTP ${status})`);
    this.name = 'TileMiss';
  }
}
/** All download slots stayed busy for `QUEUE_WAIT_MS`: the page may ask again later. */
export class TileBusy extends Error {
  constructor() {
    super('busy: the tile downloads are backed up');
    this.name = 'TileBusy';
  }
}
/** The page moved on to a newer window before this tile started. */
export class TileSuperseded extends Error {
  constructor() {
    super('superseded by a newer window');
    this.name = 'TileSuperseded';
  }
}

/** The request limiter source of each kind: MMGIS tiles have their own entry, apart from the relayed waypoint files of `mmgis`. */
const SOURCE = { gibs: 'gibs', mmgis: 'mmgis-tiles' } as const;

/** The upstream address of a tile, or null when it is not one the app asks for (the allow-list). */
export function tileAddress(ref: TileRef): string | null {
  if (!ref || typeof ref !== 'object') return null;
  if (ref.kind === 'gibs') return isGibsTile(ref.z, ref.x, ref.y) ? gibsTileUrl(ref) : null;
  if (ref.kind === 'mmgis') return typeof ref.mission === 'string' && typeof ref.layer === 'string' ? mmgisTileUrlFor({ mission: ref.mission as 'M20', id: ref.layer }, ref.z, ref.x, ref.y) : null;
  return null;
}

/** The blob row key of a tile, or null when the tile is not one the app asks for. */
export function tileKey(ref: TileRef): string | null {
  if (!tileAddress(ref)) return null;
  return ref.kind === 'gibs'
    ? `${GIBS_TILE_PREFIX}${GIBS_LAYER}/${ref.z}/${ref.x}/${ref.y}`
    : `${MMGIS_TILE_PREFIX}${ref.mission}/${ref.layer}/${ref.z}/${ref.x}/${ref.y}`;
}

const mimeOf = (bytes: Uint8Array): string | null =>
  bytes.length > 8 && bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
    : bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 ? 'image/png' : null;

export interface TileServiceOptions {
  store: KvStore;
  limiter: Limiter;
  /** the fetch to use (tests inject one) */
  fetch?: typeof fetch;
  /** OFFLINE=1: only stored tiles are served */
  offline?: boolean;
  /** whether the browser reports a network (default `navigator.onLine`) */
  online?: () => boolean;
  now?: () => number;
  caps?: Partial<typeof TILE_CAPS>;
  timeoutMs?: number;
  queueWaitMs?: number;
}

interface Waiter { resolve(): void; reject(e: Error): void; kind: string; gen: number; timer: ReturnType<typeof setTimeout>; key: string }

export class TileService {
  private readonly inflight = new Map<string, Promise<TileData>>();
  private readonly refreshing = new Set<string>();
  private queue: Waiter[] = [];
  private active = 0;
  private writes = 0;
  private readonly latestGen: Record<string, number> = {};
  private readonly now: () => number;

  constructor(private readonly o: TileServiceOptions) {
    this.now = o.now ?? Date.now;
  }

  private get online(): boolean {
    return (this.o.online ?? defaultOnline)();
  }

  /**
   * A tile's bytes. A stored tile is answered at once, even a stale one (a stale tile is refreshed in the background when the network is
   * there); a missing one is downloaded and stored. A tile the source has no file for is remembered and not asked for again for a week.
   */
  get(ref: TileRef): Promise<TileData> {
    const key = tileKey(ref);
    const url = tileAddress(ref);
    if (!key || !url) return Promise.reject(new Error('not a tile of a known layer'));
    this.supersede(ref.kind, ref.gen);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p: Promise<TileData> = this.load(ref, key, url).finally(() => {
      if (this.inflight.get(key) === p) this.inflight.delete(key);
    });
    this.inflight.set(key, p);
    return p;
  }

  /** A newer window of a kind: the older ones' queued (not yet started) downloads are dropped. */
  private supersede(kind: string, gen: number | undefined): void {
    if (typeof gen !== 'number') return;
    if (gen <= (this.latestGen[kind] ?? -Infinity)) return;
    this.latestGen[kind] = gen;
    const dropped = this.queue.filter((w) => w.kind === kind && w.gen < gen);
    this.queue = this.queue.filter((w) => !dropped.includes(w));
    for (const w of dropped) {
      clearTimeout(w.timer);
      this.inflight.delete(w.key); // a fresh ask of the same tile starts anew
      w.reject(new TileSuperseded());
    }
  }

  private async load(ref: TileRef, key: string, url: string): Promise<TileData> {
    const row = await this.o.store.getBlob(key, this.now());
    const mime = row ? mimeOf(row.data) : null;
    const stored = row && mime ? { bytes: row.data, type: mime } : undefined;
    if (stored && row) {
      const fresh = this.now() - row.fetchedAt < row.ttlMs;
      if (!fresh && !this.o.offline && this.online) this.refresh(ref, key, url);
      return stored; // fresh, or stale and shown at once while the refresh runs
    }
    if (this.o.offline) throw new Error('offline (OFFLINE=1)');
    if (!this.online) throw new Error('offline'); // nothing is stored and nothing can be asked: do not touch the limiter
    const miss = await this.o.store.get(MISS_PREFIX + key);
    if (miss && this.now() - miss.fetchedAt < miss.ttlMs) throw new TileMiss(Number(miss.value) || 404);
    return this.download(ref, key, url);
  }

  /** Renew a stale row without making the caller wait; a failure leaves the old row. */
  private refresh(ref: TileRef, key: string, url: string): void {
    if (this.refreshing.has(key)) return;
    this.refreshing.add(key);
    this.download(ref, key, url).catch(() => undefined).finally(() => this.refreshing.delete(key));
  }

  private async download(ref: TileRef, key: string, url: string): Promise<TileData> {
    await this.slot(ref.kind, ref.gen ?? -Infinity, key);
    try {
      const source = SOURCE[ref.kind];
      const r = await guardedFetch(this.o.limiter, source, url, { signal: AbortSignal.timeout(this.o.timeoutMs ?? FETCH_TIMEOUT_MS) }, {
        mode: 'poll', fetch: this.o.fetch, online: this.o.online, // the wait for the spacing gap is the source's `maxWaitMs`
      });
      if ('limited' in r) throw new LimitedError(source, r.retryAt, r.reason, r.kind, r.blockKind);
      if (r.response.status === 403 || r.response.status === 404) {
        await this.o.store.put(MISS_PREFIX + key, r.response.status, MISS_TTL_MS, this.now()).catch(() => undefined);
        throw new TileMiss(r.response.status);
      }
      if (!r.response.ok) throw new Error(`HTTP ${r.response.status}`);
      const bytes = new Uint8Array(await r.response.arrayBuffer());
      const type = mimeOf(bytes);
      if (!type) throw new Error(`not an image (${r.response.headers.get('content-type') ?? 'unknown type'}, ${bytes.length} bytes)`);
      await this.keep(ref, key, bytes);
      return { bytes, type };
    } finally {
      this.release();
    }
  }

  private async keep(ref: TileRef, key: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.o.store.putBlob(key, bytes, TILE_TTL_MS, this.now());
      await this.o.store.delete(MISS_PREFIX + key).catch(() => undefined);
    } catch (err) {
      // a full or closed store must not lose a good answer
      console.warn(`[tiles] could not store ${key}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // the trim runs on its own, outside this download's slot
    if (++this.writes % TRIM_EVERY === 0) void this.trim(ref.kind).catch(() => undefined);
  }

  /** Delete the least recently used rows of a source over its cap; returns how many. */
  trim(kind: 'gibs' | 'mmgis'): Promise<number> {
    return this.o.store.trimBlobs(kind === 'gibs' ? GIBS_TILE_PREFIX : MMGIS_TILE_PREFIX, this.o.caps?.[kind] ?? TILE_CAPS[kind]);
  }

  /** Both caps once, at startup (the page may have been closed with the store over its cap); never throws. */
  trimAll(): Promise<void> {
    return Promise.all([this.trim('gibs'), this.trim('mmgis')]).then(() => undefined, () => undefined);
  }

  private slot(kind: string, gen: number, key: string): Promise<void> {
    if (this.active < CONCURRENCY) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        resolve, reject, kind, gen, key,
        timer: setTimeout(() => {
          this.queue = this.queue.filter((x) => x !== w);
          this.inflight.delete(key);
          reject(new TileBusy());
        }, this.o.queueWaitMs ?? QUEUE_WAIT_MS),
      };
      this.queue.push(w);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(); // the slot passes to the next waiter
    } else this.active--;
  }
}

const defaultOnline = (): boolean => typeof navigator === 'undefined' || navigator.onLine !== false;
