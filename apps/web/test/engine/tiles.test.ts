import { describe, expect, it } from 'vitest';
import { LimitedError, Limiter } from '../../src/engine/net/limiter';
import { LIMITS } from '../../src/engine/net/limits';
import { MemoryKv } from '../../src/engine/store';
import { RPC_TIMEOUT_MS } from '../../src/api/data-link';
import {
  CONCURRENCY, FETCH_TIMEOUT_MS, GIBS_TILE_PREFIX, LIMITER_WAIT_MS, MISS_PREFIX, MMGIS_TILE_PREFIX, QUEUE_WAIT_MS, TILE_TTL_MS, TileBusy, TileMiss,
  TileService, TileSuperseded, tileAddress, tileKey, type TileRef,
} from '../../src/engine/tiles';
import { gibsTileUrl } from '../../src/lib/earth-detail';

const T0 = Date.parse('2026-12-03T12:00:00Z');
const jpeg = (n = 64, fill = 7) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(n).fill(fill)]);
const png = () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const naples: TileRef = { kind: 'gibs', z: 4, x: 17, y: 4 };
const gale: TileRef = { kind: 'mmgis', mission: 'MSL', layer: 'gale', z: 12, x: 3611, y: 1993 };

/** a clock the limiter's waits move, and a fetch that answers every address with `body` and records what was asked */
function rig(body: () => Uint8Array = () => jpeg(), opts: { caps?: { gibs?: number; mmgis?: number }; online?: boolean; offline?: boolean; store?: MemoryKv } = {}) {
  let t = T0;
  const store = opts.store ?? new MemoryKv();
  const asked: string[] = [];
  const state = { online: opts.online ?? true, fail: false, status: 200, statusOf: undefined as undefined | ((url: string) => number), active: 0, maxActive: 0, hold: false };
  let release: (() => void)[] = [];
  const fetchImpl = (async (url: string) => {
    asked.push(String(url));
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    if (state.hold) await new Promise<void>((r) => release.push(r));
    state.active--;
    if (state.fail) throw new TypeError('Failed to fetch');
    const status = state.statusOf?.(String(url)) ?? state.status;
    return new Response(status === 200 ? (body() as BodyInit) : 'no', { status, headers: { 'content-type': 'image/jpeg' } });
  }) as unknown as typeof fetch;
  const limiter = new Limiter(store, { limits: LIMITS, now: () => t, sleep: async (ms) => { t += ms; } });
  const service = (extra: { queueWaitMs?: number } = {}) => new TileService({ store, limiter, fetch: fetchImpl, now: () => t, online: () => state.online, offline: opts.offline, caps: opts.caps, ...extra });
  return { store, asked, state, service, advance: (ms: number) => { t += ms; }, now: () => t, releaseAll: () => { release.forEach((r) => r()); release = []; } };
}

describe('tile addresses', () => {
  it('keys a GIBS tile by layer and position and a MMGIS tile by mission, layer and position', () => {
    expect(tileKey(naples)).toBe(`${GIBS_TILE_PREFIX}BlueMarble_ShadedRelief_Bathymetry/4/17/4`);
    expect(tileKey(gale)).toBe(`${MMGIS_TILE_PREFIX}MSL/gale/12/3611/1993`);
    expect(tileAddress(naples)).toBe(gibsTileUrl(naples));
    expect(tileAddress(gale)).toBe('https://mars.nasa.gov/mmgis-maps/MSL/Layers/MSL_CTX_ortho_mosaic_6m/12/3611/1993.png');
  });

  it('knows no other tile (the allow-list)', () => {
    for (const bad of [
      { kind: 'gibs', z: 2, x: 0, y: 0 }, { kind: 'gibs', z: 4, x: 99, y: 0 }, { kind: 'gibs', z: 4.5, x: 0, y: 0 },
      { kind: 'mmgis', mission: 'MSL', layer: 'nope', z: 12, x: 1, y: 1 }, { kind: 'mmgis', mission: '../x', layer: 'gale', z: 12, x: 3611, y: 1993 },
      { kind: 'other', z: 4, x: 1, y: 1 }, null, 'x',
    ]) {
      expect(tileKey(bad as never)).toBeNull();
    }
  });
});

describe('TileService', () => {
  it('downloads a missing tile once, keeps it in the blob store and answers the next ask from there without a request', async () => {
    const r = rig();
    const a = await r.service().get(naples);
    expect(a.type).toBe('image/jpeg');
    expect(r.asked).toEqual([gibsTileUrl(naples)]);
    expect((await r.store.blobInfo(tileKey(naples)!))?.bytes).toBe(jpeg().length);
    // a new service over the same store (a reload of the page): no request
    const b = await r.service().get(naples);
    expect(r.asked).toHaveLength(1);
    expect(Array.from(b.bytes)).toEqual(Array.from(a.bytes));
    expect(b.type).toBe('image/jpeg');
  });

  it('asks two callers of one tile with one request', async () => {
    const r = rig();
    const s = r.service();
    await Promise.all([s.get(naples), s.get(naples)]);
    expect(r.asked).toHaveLength(1);
  });

  it('counts every download against the source limits (gibs, and mmgis-tiles for Mars)', async () => {
    const r = rig();
    await r.service().get(naples);
    await r.service().get(naples); // a hit: not counted
    expect((await new Limiter(r.store, { limits: LIMITS, now: r.now }).state('gibs')).hour?.count).toBe(1);
    r.state.status = 200;
    await r.service().get(gale);
    expect((await new Limiter(r.store, { limits: LIMITS, now: r.now }).state('mmgis-tiles')).hour?.count).toBe(1);
  });

  it('stores a MMGIS PNG and serves it as image/png', async () => {
    const r = rig(png);
    expect((await r.service().get(gale)).type).toBe('image/png');
    r.asked.length = 0;
    expect((await r.service().get(gale)).type).toBe('image/png');
    expect(r.asked).toEqual([]);
  });

  it('shows a stored tile offline, even a stale one, and fails for a tile it never had', async () => {
    const r = rig();
    await r.service().get(naples);
    r.advance(TILE_TTL_MS + 1000); // stale
    r.state.online = false;
    r.asked.length = 0;
    const off = await r.service().get(naples);
    expect(off.bytes.length).toBe(jpeg().length);
    expect(r.asked).toEqual([]); // offline: the network is not tried for a tile that is held
    r.state.fail = true; // and a tile never held cannot come from nowhere
    await expect(r.service().get({ kind: 'gibs', z: 4, x: 16, y: 4 })).rejects.toThrow();
    // OFFLINE=1 behaves the same with the browser online
    const o = rig(undefined, { offline: true, store: r.store });
    expect((await o.service().get(naples)).bytes.length).toBe(jpeg().length);
    expect(o.asked).toEqual([]);
  });

  it('shows a stale tile at once and refreshes it in the background; a failed refresh leaves the old one', async () => {
    let fill = 9;
    const r = rig(() => jpeg(64, fill));
    await r.service().get(naples);
    r.advance(TILE_TTL_MS + 1000);
    r.state.fail = true;
    expect((await r.service().get(naples)).bytes[10]).toBe(9); // network down: the stored one
    r.state.fail = false;
    r.state.hold = true; // a slow network: the answer does not wait for it
    fill = 5;
    r.advance(60_000);
    expect((await r.service().get(naples)).bytes[10]).toBe(9);
    r.state.hold = false;
    r.releaseAll();
    for (let i = 0; i < 20 && (await r.service().get(naples)).bytes[10] !== 5; i++) await new Promise((x) => setTimeout(x, 2));
    expect((await r.service().get(naples)).bytes[10]).toBe(5); // renewed
  });

  it('keeps nothing of an answer that is not an image or not a success', async () => {
    const r = rig(() => new TextEncoder().encode('<?xml version="1.0"?><ServiceExceptionReport/>'));
    await expect(r.service().get(naples)).rejects.toThrow(/not an image/);
    expect(await r.store.blobInfo(tileKey(naples)!)).toBeUndefined();
    const e = rig();
    e.state.status = 503;
    await expect(e.service().get(naples)).rejects.toThrow(/503/);
    expect(await e.store.blobInfo(tileKey(naples)!)).toBeUndefined();
  });

  it('is limited without a request while the source blocks us (a 429 backs off for 15 min)', async () => {
    const r = rig();
    r.state.status = 429;
    const s = r.service();
    await expect(s.get(naples)).rejects.toThrow();
    r.state.status = 200;
    await expect(s.get({ ...naples, x: 16 })).rejects.toBeInstanceOf(LimitedError);
    expect(r.asked).toHaveLength(1);
  });

  it('trims the least recently used tiles over the cap, keeping the ones read lately', async () => {
    const r = rig(() => jpeg(92), { caps: { gibs: 450 } }); // 100 bytes a tile
    const s = r.service();
    const tiles = [0, 1, 2, 3, 4, 5].map((i): TileRef => ({ kind: 'gibs', z: 4, x: i, y: 4 }));
    for (const t of tiles) {
      await s.get(t);
      r.advance(5 * 60_000);
    }
    r.advance(5 * 60_000);
    await r.service().get(tiles[0]); // read again: now the most recently used
    expect(await s.trim('gibs')).toBeGreaterThan(0);
    const left = (await Promise.all(tiles.map((t) => r.store.blobInfo(tileKey(t)!)))).map((i) => !!i);
    expect(left[0]).toBe(true); // used last
    expect(left[1]).toBe(false); // used longest ago
    expect((await r.store.blobStats(GIBS_TILE_PREFIX)).bytes).toBeLessThanOrEqual(450);
  });

  it('trims by itself every so many writes and leaves the Mars tiles alone', async () => {
    const r = rig(() => jpeg(92), { caps: { gibs: 1500 } });
    const s = r.service();
    for (let i = 0; i < 40; i++) {
      await s.get({ kind: 'gibs', z: 6, x: i, y: 20 });
      r.advance(1000);
    }
    await new Promise((x) => setTimeout(x, 5)); // the trim runs on its own, off the download
    expect((await r.store.blobStats(GIBS_TILE_PREFIX)).bytes).toBeLessThanOrEqual(1500 + 8 * 100);
    expect((await r.store.blobStats(GIBS_TILE_PREFIX)).count).toBeLessThan(40);
    await s.get(gale);
    expect((await r.store.blobStats(MMGIS_TILE_PREFIX)).count).toBe(1);
  });

  it('downloads at most four tiles at once', async () => {
    const r = rig();
    r.state.hold = true;
    const s = r.service();
    const all = Array.from({ length: 10 }, (_, i) => s.get({ kind: 'gibs', z: 5, x: i, y: 10 }));
    for (let i = 0; i < 50 && r.state.active < CONCURRENCY; i++) await new Promise((x) => setTimeout(x, 1));
    expect(r.state.active).toBe(CONCURRENCY);
    for (let i = 0; i < 10; i++) {
      r.releaseAll();
      await new Promise((x) => setTimeout(x, 2));
    }
    r.state.hold = false;
    r.releaseAll();
    await Promise.all(all);
    expect(r.state.maxActive).toBeLessThanOrEqual(CONCURRENCY);
    expect(r.asked).toHaveLength(10);
  });

  it('rejects a tile that is not on the allow-list without asking anyone', async () => {
    const r = rig();
    await expect(r.service().get({ kind: 'gibs', z: 2, x: 0, y: 0 })).rejects.toThrow(/not a tile/);
    expect(r.asked).toEqual([]);
  });

  it('treats HTTP 403 and 404 on a tile as that tile missing, remembers it, and keeps the source open', async () => {
    const r = rig();
    r.state.statusOf = (u) => (u.endsWith('/1993.png') ? 403 : u.includes('BBOX=0,') ? 404 : 200);
    const s = r.service();
    await expect(s.get(gale)).rejects.toBeInstanceOf(TileMiss); // the S3 host answers 403 for a missing key
    expect(await r.store.get(MISS_PREFIX + tileKey(gale))).toMatchObject({ value: 403, ttlMs: 7 * 86_400_000 });
    r.asked.length = 0;
    await expect(s.get(gale)).rejects.toBeInstanceOf(TileMiss);
    expect(r.asked).toEqual([]); // not asked again
    // other Mars tiles still load: one hole in a mosaic is not a block of the source
    r.state.statusOf = undefined;
    const other: TileRef = { ...gale, y: 1994 };
    await expect(s.get(other)).resolves.toMatchObject({ type: 'image/jpeg' });
    expect(r.asked).toHaveLength(1);
    // after a week it is asked again, and a good answer clears the memory
    r.advance(8 * 86_400_000);
    await s.get(gale);
    expect(await r.store.get(MISS_PREFIX + tileKey(gale))).toBeUndefined();
  });

  it('gives up waiting for a download slot after the queue time with a busy failure, and the next ask still works', async () => {
    const r = rig();
    r.state.hold = true;
    const s = r.service({ queueWaitMs: 30 });
    const busy = Array.from({ length: CONCURRENCY }, (_, i) => s.get({ kind: 'gibs', z: 5, x: i, y: 10 }));
    for (let i = 0; i < 50 && r.state.active < CONCURRENCY; i++) await new Promise((x) => setTimeout(x, 1));
    await expect(s.get({ kind: 'gibs', z: 5, x: 9, y: 10 })).rejects.toBeInstanceOf(TileBusy);
    r.state.hold = false;
    r.releaseAll();
    await Promise.all(busy);
    await expect(s.get({ kind: 'gibs', z: 5, x: 9, y: 10 })).resolves.toBeDefined();
  });

  it('leaves the RPC more time than a tile can take: queue wait + limiter wait + download', () => {
    expect(RPC_TIMEOUT_MS.tile!).toBeGreaterThan(QUEUE_WAIT_MS + LIMITER_WAIT_MS + FETCH_TIMEOUT_MS);
    expect(LIMITS.gibs.maxWaitMs).toBe(LIMITER_WAIT_MS); // the one wait the engine uses, not a second hard-coded number
    expect(LIMITS['mmgis-tiles'].maxWaitMs).toBe(LIMITER_WAIT_MS);
  });

  it('offline with nothing stored fails before the limiter is asked', async () => {
    const r = rig(undefined, { online: false });
    await expect(r.service().get(naples)).rejects.toThrow(/offline/);
    expect(r.asked).toEqual([]);
    expect(await r.store.get('limit:gibs')).toBeUndefined(); // no attempt counted
  });

  it('pauses all tiles after a network failure so retries cannot use up the hourly cap', async () => {
    const r = rig();
    r.state.fail = true;
    const s = r.service();
    await expect(s.get(naples)).rejects.toThrow();
    r.state.fail = false;
    await expect(s.get({ ...naples, x: 16 })).rejects.toBeInstanceOf(LimitedError);
    expect(r.asked).toHaveLength(1);
    r.advance(20_000); // the first pause is 15 s
    await expect(s.get({ ...naples, x: 16 })).resolves.toBeDefined();
  });

  it('drops the queued downloads of an older window when a newer one asks, so the newest is fetched first', async () => {
    const r = rig();
    r.state.hold = true;
    const s = r.service();
    const old = Array.from({ length: 7 }, (_, i) => s.get({ kind: 'gibs', z: 5, x: i, y: 10, gen: 1 }));
    old.forEach((p) => p.catch(() => undefined));
    for (let i = 0; i < 50 && r.state.active < CONCURRENCY; i++) await new Promise((x) => setTimeout(x, 1));
    const fresh = s.get({ kind: 'gibs', z: 5, x: 20, y: 10, gen: 2 });
    const settled = await Promise.allSettled(old.slice(CONCURRENCY));
    expect(settled.every((x) => x.status === 'rejected' && x.reason instanceof TileSuperseded)).toBe(true); // the three that had not started
    r.state.hold = false;
    r.releaseAll();
    for (let i = 0; i < 10; i++) {
      r.releaseAll();
      await new Promise((x) => setTimeout(x, 2));
    }
    await expect(fresh).resolves.toBeDefined();
    expect(r.asked).toHaveLength(CONCURRENCY + 1); // the started four and the new one; the dropped three were never sent
    // the dropped tile asked again (in the new window) is a fresh request, not the dead promise
    await expect(s.get({ kind: 'gibs', z: 5, x: 6, y: 10, gen: 2 })).resolves.toBeDefined();
  });

  it('trims both sources at startup', async () => {
    const r = rig(() => jpeg(92), { caps: { gibs: 250, mmgis: 150 } });
    const first = r.service();
    await first.get(naples);
    await first.get({ ...naples, x: 16 });
    await first.get({ ...naples, x: 15 });
    await first.get(gale);
    await first.get({ ...gale, y: 1994 });
    await first.trimAll();
    expect((await r.store.blobStats(GIBS_TILE_PREFIX)).bytes).toBeLessThanOrEqual(250);
    expect((await r.store.blobStats(MMGIS_TILE_PREFIX)).bytes).toBeLessThanOrEqual(150);
  });
});
