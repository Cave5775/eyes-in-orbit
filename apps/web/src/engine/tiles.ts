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

export type TileRef =
  | { kind: 'gibs'; z: number; x: number; y: number }
  | { kind: 'mmgis'; mission: string; layer: string; z: number; x: number; y: number };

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
}

export class TileService {
  private readonly inflight = new Map<string, Promise<TileData>>();
  private queue: (() => void)[] = [];
  private active = 0;
  private writes = 0;
  private readonly now: () => number;

  constructor(private readonly o: TileServiceOptions) {
    this.now = o.now ?? Date.now;
  }

  /** A tile's bytes: from the store while fresh, else downloaded and stored; a stale row stands in when the download cannot happen or fails. */
  get(ref: TileRef): Promise<TileData> {
    const key = tileKey(ref);
    const url = tileAddress(ref);
    if (!key || !url) return Promise.reject(new Error('not a tile of a known layer'));
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = this.load(ref, key, url).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async load(ref: TileRef, key: string, url: string): Promise<TileData> {
    const row = await this.o.store.getBlob(key, this.now());
    const stored = row && mimeOf(row.data) ? { bytes: row.data, type: mimeOf(row.data)! } : undefined;
    const fresh = !!row && !!stored && this.now() - row.fetchedAt < row.ttlMs;
    if (stored && (fresh || this.o.offline || !(this.o.online ?? defaultOnline)())) return stored;
    try {
      return await this.download(ref, key, url);
    } catch (err) {
      if (stored) return stored; // a stale tile beats none (offline, blocked, a failed answer)
      throw err;
    }
  }

  private async download(ref: TileRef, key: string, url: string): Promise<TileData> {
    if (this.o.offline) throw new Error('offline (OFFLINE=1)');
    await this.slot();
    try {
      const source = SOURCE[ref.kind];
      const r = await guardedFetch(this.o.limiter, source, url, { signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000) }, {
        mode: 'poll', waitMs: 5_000, fetch: this.o.fetch, online: this.o.online,
      });
      if ('limited' in r) throw new LimitedError(source, r.retryAt, r.reason, r.kind, r.blockKind);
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
      if (++this.writes % TRIM_EVERY === 0) await this.trim(ref.kind);
    } catch (err) {
      // a full or closed store must not lose a good answer
      console.warn(`[tiles] could not store ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Delete the least recently used rows of a source over its cap; returns how many. */
  trim(kind: 'gibs' | 'mmgis'): Promise<number> {
    return this.o.store.trimBlobs(kind === 'gibs' ? GIBS_TILE_PREFIX : MMGIS_TILE_PREFIX, this.o.caps?.[kind] ?? TILE_CAPS[kind]);
  }

  private slot(): Promise<void> {
    if (this.active < CONCURRENCY) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next(); // the slot passes to the next waiter
    else this.active--;
  }
}

const defaultOnline = (): boolean => typeof navigator === 'undefined' || navigator.onLine !== false;
