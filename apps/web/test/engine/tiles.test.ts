import { describe, expect, it } from 'vitest';
import { LimitedError, Limiter } from '../../src/engine/net/limiter';
import { LIMITS } from '../../src/engine/net/limits';
import { MemoryKv } from '../../src/engine/store';
import {
  CONCURRENCY, GIBS_TILE_PREFIX, MMGIS_TILE_PREFIX, TILE_TTL_MS, TileService, tileAddress, tileKey, type TileRef,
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
  const state = { online: opts.online ?? true, fail: false, status: 200, active: 0, maxActive: 0, hold: false };
  let release: (() => void)[] = [];
  const fetchImpl = (async (url: string) => {
    asked.push(String(url));
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    if (state.hold) await new Promise<void>((r) => release.push(r));
    state.active--;
    if (state.fail) throw new TypeError('Failed to fetch');
    return new Response(state.status === 200 ? (body() as BodyInit) : 'no', { status: state.status, headers: { 'content-type': 'image/jpeg' } });
  }) as unknown as typeof fetch;
  const limiter = new Limiter(store, { limits: LIMITS, now: () => t, sleep: async (ms) => { t += ms; } });
  const service = () => new TileService({ store, limiter, fetch: fetchImpl, now: () => t, online: () => state.online, offline: opts.offline, caps: opts.caps });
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

  it('refreshes a stale tile when the network works and keeps the old one when it does not', async () => {
    let fill = 9;
    const r = rig(() => jpeg(64, fill));
    await r.service().get(naples);
    r.advance(TILE_TTL_MS + 1000);
    r.state.fail = true;
    const old = await r.service().get(naples);
    expect(old.bytes[10]).toBe(9); // the stored one stands in
    r.state.fail = false;
    r.advance(10_000);
    fill = 5;
    expect((await r.service().get(naples)).bytes[10]).toBe(5); // the refreshed bytes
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
});
