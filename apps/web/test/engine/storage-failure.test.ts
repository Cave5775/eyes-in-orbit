import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { MPCORB_SAMPLE } from '@eio/core';
import { putGate, readBackoff, backoffKey } from '../../src/engine/backoff';
import { MPCORB_META_KEY, MPCORB_PENDING_KEY, mpcorbChunkKey, packMpcorbStream, storePacked, storedMinorPlanets, type StoredMeta } from '../../src/engine/connectors/minor-planets';
import { guardedFetch } from '../../src/engine/net/guarded-fetch';
import { Limiter, limitKey } from '../../src/engine/net/limiter';
import type { SourceLimit } from '../../src/engine/net/limits';
import { MemoryKv, withQuotaRetry, type KvStore } from '../../src/engine/store';
import { watchWrites } from '../../src/engine/store/write-watch';
import { createQuotaRelief } from '../../src/engine/store/quota-relief';
import { GIBS_TILE_PREFIX, MMGIS_TILE_PREFIX } from '../../src/engine/tiles';
import { textureKey } from '../../src/engine/textures';

const T0 = Date.parse('2026-11-01T10:00:00Z');
const GZ = gzipSync(Buffer.from(MPCORB_SAMPLE, 'latin1'));
const quota = () => new DOMException('full', 'QuotaExceededError');

/** a store whose writes can be made to fail the way a full IndexedDB does */
class FailingKv extends MemoryKv {
  failing = true;
  override async put(...a: Parameters<MemoryKv['put']>): Promise<void> {
    if (this.failing) throw quota();
    return super.put(...a);
  }
  override async putBlob(...a: Parameters<MemoryKv['putBlob']>): Promise<void> {
    if (this.failing) throw quota();
    return super.putBlob(...a);
  }
}

const table = (over: Partial<SourceLimit> = {}): Record<string, SourceLimit> => ({ src: { label: 'src', policy: 'test', minSpacingMs: 2000, ...over } });
function rig(limits: Record<string, SourceLimit>, store: KvStore = new FailingKv()) {
  const c = { t: T0 };
  const limiter = new Limiter(store, { limits, now: () => c.t, sleep: async (ms) => { c.t += ms; } });
  return { c, store, limiter };
}

describe('limiter when storage refuses writes', () => {
  it('still sends, and spacing, caps and blocks hold within the tab', async () => {
    const { c, limiter } = rig(table({ perMinute: 3, blockOn: { 429: 3_600_000 } }));
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('x', { status: 200 }));
    const send = () => guardedFetch(limiter, 'src', 'https://example.test/', undefined, { mode: 'demand', fetch: fetchImpl });
    expect(await send()).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await send()).toMatchObject({ limited: true, kind: 'spacing' }); // nothing is stored, the gap still holds
    c.t += 2000;
    expect(await send()).toMatchObject({ ok: true });
    c.t += 2000;
    expect(await send()).toMatchObject({ ok: true });
    c.t += 2000;
    expect(await send()).toMatchObject({ limited: true, kind: 'cap' }); // 3 per minute, counted in memory
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(limiter.writeError).toMatch(/QuotaExceeded/);
    c.t += 60_000;
    await limiter.report('src', { status: 429 });
    c.t += 5000;
    expect(await send()).toMatchObject({ limited: true, kind: 'blocked' });
    await limiter.block('src', 3 * 3_600_000, 'manual');
    expect((await limiter.state('src')).blockReason).toBe('manual');
    expect(await limiter.clearBlock('src')).toBe(true);
    expect((await limiter.state('src')).blockedUntil).toBeUndefined();
    expect((await limiter.state('src')).nextAllowedAt).toBeGreaterThan(0); // spacing survived the lift
  });

  it('the in-memory state wins over an older stored row, and is written back once writes work', async () => {
    const store = new FailingKv();
    store.failing = false;
    const { c, limiter } = rig(table({ perMinute: 5 }), store);
    await limiter.acquire('src', 'demand');
    const old = (await store.get<{ nextAllowedAt: number }>(limitKey('src')))!.value.nextAllowedAt;
    store.failing = true;
    c.t += 2000;
    await limiter.acquire('src', 'demand');
    const stored = (await store.get<{ nextAllowedAt: number }>(limitKey('src')))!.value.nextAllowedAt;
    expect(stored).toBe(old); // the new attempt could not be written
    expect((await limiter.state('src')).nextAllowedAt).toBe(T0 + 4000); // but it counts
    expect((await limiter.state('src')).minute?.count).toBe(2);
    store.failing = false;
    c.t += 2000;
    await limiter.acquire('src', 'demand');
    expect(limiter.writeError).toBeUndefined();
    const back = (await store.get<{ minute: { count: number } }>(limitKey('src')))!.value;
    expect(back.minute.count).toBe(3);
  });

  it('writes the other sources back as well when writes recover', async () => {
    const store = new FailingKv();
    const limits = { a: { label: 'a', policy: 't', minSpacingMs: 1000 }, b: { label: 'b', policy: 't', minSpacingMs: 1000 } } satisfies Record<string, SourceLimit>;
    const { c, limiter } = rig(limits, store);
    await limiter.acquire('a', 'demand');
    await limiter.acquire('b', 'demand');
    expect(await store.get(limitKey('a'))).toBeUndefined();
    store.failing = false;
    c.t += 1000;
    await limiter.acquire('a', 'demand');
    for (let i = 0; i < 20 && !(await store.get(limitKey('b'))); i++) await new Promise((r) => setTimeout(r, 1));
    expect((await store.get<{ nextAllowedAt: number }>(limitKey('b')))?.value.nextAllowedAt).toBe(T0 + 1000);
  });

  it('a failure gate that cannot be saved still holds', async () => {
    const store = new FailingKv();
    await putGate(store, 'gate-src', { failures: 2, notBefore: T0 + 5000, message: 'x' }, 1000, T0);
    expect(await store.get(backoffKey('gate-src'))).toBeUndefined();
    expect((await readBackoff(store, 'gate-src'))?.notBefore).toBe(T0 + 5000);
    store.failing = false;
    await putGate(store, 'gate-src', { failures: 3, notBefore: T0 + 9000, message: 'y' }, 1000, T0 + 10);
    expect((await readBackoff(store, 'gate-src'))?.failures).toBe(3);
  });
});

/** a store with a byte capacity: a write that does not fit fails with QuotaExceededError, and writes go through the quota hook like IdbKv's */
class CapKv extends MemoryKv {
  hook?: ReturnType<typeof createQuotaRelief>;
  constructor(readonly cap: number) { super(); }
  private async used(): Promise<number> {
    let n = 0;
    for (const p of ['gibs-tile:', 'mmgis-tile:', 'texture:', 'mpcorb:', 'other:', 'credential:', 'limit:']) n += (await this.blobStats(p)).bytes;
    return n;
  }
  override async putBlob(key: string, data: Uint8Array, ttlMs: number, fetchedAt?: number): Promise<void> {
    return withQuotaRetry(async () => {
      if ((await this.used()) + data.byteLength > this.cap) throw quota();
      return super.putBlob(key, data, ttlMs, fetchedAt);
    }, this.hook, { store: 'blob', key });
  }
}
const bytes = (n: number) => new Uint8Array(n).fill(7);

async function seedMinorPlanets(kv: KvStore, gen: number, chunks = 2, size = 100): Promise<StoredMeta> {
  const chunkBytes = Array.from({ length: chunks }, () => size);
  for (let k = 0; k < chunks; k++) await kv.putBlob(mpcorbChunkKey(gen, k), bytes(size), 1e9, gen);
  const meta = { count: 10, gen, chunks, chunkSize: 5, bytes: size * chunks, chunkBytes, fetchedAt: gen } as unknown as StoredMeta;
  await kv.put(MPCORB_META_KEY, meta, 1e9, gen);
  return meta;
}
async function seedTiles(kv: KvStore, n: number, size = 100) {
  for (let i = 0; i < n; i++) await kv.putBlob(`${i % 2 ? GIBS_TILE_PREFIX : MMGIS_TILE_PREFIX}t${i}`, bytes(size), 1e9, T0 + i);
}

describe('quota relief', () => {
  const free: <T>(n: string, fn: () => Promise<T>) => Promise<T | undefined> = (_n, fn) => fn(); // no download holds the lock
  const rigCap = (cap: number, tryLock: Parameters<typeof createQuotaRelief>[0]['tryLock'] = free) => {
    const kv = new CapKv(cap);
    const changed = vi.fn();
    kv.hook = createQuotaRelief({ store: () => kv, onMinorPlanetsChanged: changed, tryLock });
    return { kv, changed };
  };

  it('frees close-up tiles first and keeps the minor-planet set when that is enough', async () => {
    const { kv, changed } = rigCap(1000);
    await seedMinorPlanets(kv, 5);
    await seedTiles(kv, 8); // 200 + 800 = 1000: full
    await kv.putBlob('other:1', bytes(300), 1e9, T0);
    expect(await storedMinorPlanets(kv)).toBeDefined();
    expect(changed).not.toHaveBeenCalled();
    // trimmed to half first (500 freed), and the second stage to zero is not needed
    expect((await kv.blobStats(GIBS_TILE_PREFIX)).bytes + (await kv.blobStats(MMGIS_TILE_PREFIX)).bytes).toBeLessThanOrEqual(500);
    expect((await kv.blobStats(GIBS_TILE_PREFIX)).bytes + (await kv.blobStats(MMGIS_TILE_PREFIX)).bytes).toBeGreaterThan(0);
  });

  it('goes on to textures and then the minor-planet set, deleting meta first, and tells the page', async () => {
    const { kv, changed } = rigCap(1000);
    await seedMinorPlanets(kv, 5, 2, 100);
    await kv.putBlob(textureKey('MARS'), bytes(300), 1e9, T0);
    await seedTiles(kv, 5, 100); // 200 + 300 + 500 = 1000
    await kv.putBlob('credential:x', bytes(900), 1e9, T0); // needs nearly everything
    expect((await kv.blobStats(GIBS_TILE_PREFIX)).bytes + (await kv.blobStats(MMGIS_TILE_PREFIX)).bytes).toBe(0);
    expect((await kv.blobStats('texture:')).bytes).toBe(0);
    expect(await kv.get(MPCORB_META_KEY)).toBeUndefined();
    expect(await storedMinorPlanets(kv)).toBeUndefined();
    expect((await kv.blobStats('mpcorb:')).bytes).toBe(0); // no half-deleted set left behind
    expect(changed).toHaveBeenCalled();
  });

  it('a failing tile write never touches the minor-planet set or the textures', async () => {
    const { kv, changed } = rigCap(1000);
    await seedMinorPlanets(kv, 5, 2, 100);
    await kv.putBlob(textureKey('MARS'), bytes(700), 1e9, T0);
    await expect(kv.putBlob(`${GIBS_TILE_PREFIX}new`, bytes(200), 1e9, T0)).rejects.toThrow(); // nothing of its own to free
    expect(await storedMinorPlanets(kv)).toBeDefined();
    expect((await kv.blobStats('texture:')).bytes).toBe(700);
    expect(changed).not.toHaveBeenCalled();
  });

  it('a refresh that does not fit fails and leaves the old complete set readable, its own partial rows cleaned up', async () => {
    const { bytes: packed } = await packMpcorbStream(new Blob([GZ]).stream(), { builtAt: T0 });
    const { kv } = rigCap(100 * 2 + 50);
    await seedMinorPlanets(kv, 5, 2, 100);
    await expect(storePacked(kv, packed, T0 + 1000)).rejects.toThrow();
    expect(await storedMinorPlanets(kv)).toBeDefined(); // the old set stays
    expect((await kv.blobStats('mpcorb:')).bytes).toBe(200);
    expect(await kv.get(MPCORB_PENDING_KEY)).toBeUndefined();
  });

  it('a commit over a chunk that is gone fails loudly', async () => {
    const { bytes: packed } = await packMpcorbStream(new Blob([GZ]).stream(), { builtAt: T0 });
    class Lossy extends MemoryKv { override async putBlob(): Promise<void> { /* silently not stored */ } }
    const kv = new Lossy();
    await expect(storePacked(kv, packed, T0)).rejects.toThrow(/gone before the commit/);
    expect(await kv.get(MPCORB_META_KEY)).toBeUndefined();
    expect(await kv.get(MPCORB_PENDING_KEY)).toBeUndefined();
  });

  it('a small write while a download holds the lock leaves every minor-planet row alone, pending rows included', async () => {
    const held = async () => undefined; // the lock is taken (by a download in this tab or another)
    const { kv, changed } = rigCap(1000, held);
    await seedMinorPlanets(kv, 5, 2, 100);
    await kv.put(MPCORB_PENDING_KEY, { gen: 9 }, 1e9, 9);
    for (let k = 0; k < 7; k++) await kv.putBlob(mpcorbChunkKey(9, k), bytes(100), 1e9, 9); // 900 in all
    await expect(kv.putBlob('credential:x', bytes(300), 1e9, T0)).rejects.toThrow();
    expect(await storedMinorPlanets(kv)).toBeDefined();
    expect(await kv.get(MPCORB_PENDING_KEY)).toBeDefined();
    expect((await kv.blobStats('mpcorb:')).bytes).toBe(900);
    expect(changed).not.toHaveBeenCalled();
  });

  it('limiter and failure-gate rows never evict a complete catalogue; the meta commit may replace the old set', async () => {
    const { kv } = rigCap(300);
    await seedMinorPlanets(kv, 5, 2, 100);
    await expect(kv.putBlob('limit:src', bytes(150), 1e9, T0)).rejects.toThrow();
    expect(await storedMinorPlanets(kv)).toBeDefined();
  });

  /** the meta row does not fit while `full()` says so */
  class MetaFull extends MemoryKv {
    constructor(public full: () => Promise<boolean>) { super(); }
    override async put(key: string, ...a: [unknown, number, number?]): Promise<void> {
      if (key === MPCORB_META_KEY && (await this.full())) throw quota();
      return super.put(key, ...a);
    }
  }

  it('a renew with an orphan pending marker and a full store keeps the set readable: the hook never touches minor-planet rows', async () => {
    let armed = false;
    const kv = new MetaFull(async () => armed);
    await seedMinorPlanets(kv, 5, 2, 100);
    armed = true;
    await kv.put(MPCORB_PENDING_KEY, { gen: 9 }, 1e9, 9); // left by a tab that closed
    const hook = createQuotaRelief({ store: () => kv, tryLock: async (_n, fn) => fn() });
    await expect(withQuotaRetry(() => kv.put(MPCORB_META_KEY, { x: 1 }, 1e9), hook, { store: 'kv', key: MPCORB_META_KEY })).rejects.toThrow();
    expect(await storedMinorPlanets(kv)).toBeDefined();
    expect((await kv.blobStats('mpcorb:')).bytes).toBe(200);
  });

  it('the commit frees the old generation itself when the meta row does not fit, and retries once', async () => {
    const { bytes: packed } = await packMpcorbStream(new Blob([GZ]).stream(), { builtAt: T0 });
    let armed = false;
    const kv: MetaFull = new MetaFull(async () => armed && !!(await kv.blobInfo(mpcorbChunkKey(5, 0))));
    await seedMinorPlanets(kv, 5, 1, 100);
    armed = true;
    const meta = await storePacked(kv, packed, T0 + 1000);
    expect(meta.gen).toBe(T0 + 1000);
    expect(await storedMinorPlanets(kv)).toMatchObject({ meta: { gen: T0 + 1000 } });
    expect(await kv.blobInfo(mpcorbChunkKey(5, 0))).toBeUndefined();
    expect(await kv.get(MPCORB_PENDING_KEY)).toBeUndefined();
  });

  it('a commit that fails twice leaves no orphan rows and no meta row over missing chunks', async () => {
    const { bytes: packed } = await packMpcorbStream(new Blob([GZ]).stream(), { builtAt: T0 });
    let armed = false;
    const kv = new MetaFull(async () => armed);
    await seedMinorPlanets(kv, 5, 1, 100);
    armed = true;
    await expect(storePacked(kv, packed, T0 + 1000)).rejects.toThrow();
    expect(await kv.get(MPCORB_META_KEY)).toBeUndefined();
    expect(await storedMinorPlanets(kv)).toBeUndefined();
    expect((await kv.blobStats('mpcorb:')).bytes).toBe(0);
    expect(await kv.get(MPCORB_PENDING_KEY)).toBeUndefined();
  });

  it('says nothing was freed when there is nothing to free, and shares one run between failures at once', async () => {
    const { kv } = rigCap(100);
    await kv.putBlob('other:0', bytes(100), 1e9, T0);
    await expect(kv.putBlob('other:1', bytes(50), 1e9, T0)).rejects.toThrow();
    const kv2 = new CapKv(1000);
    await seedTiles(kv2, 10);
    const trim = vi.spyOn(kv2, 'trimBlobs');
    kv2.hook = createQuotaRelief({ store: () => kv2 });
    await Promise.all([kv2.putBlob('other:a', bytes(100), 1e9, T0), kv2.putBlob('other:b', bytes(100), 1e9, T0)]);
    expect((await kv2.blobStats('other:')).bytes).toBe(200);
    expect(trim.mock.calls.length).toBeLessThanOrEqual(2 * 2 * 2); // one run (two prefixes per stage), not one per failing write
  });
});

describe('write watch', () => {
  it('a failure stays until a put of the same kind succeeds: deletes and other keys do not hide it', async () => {
    const inner = new FailingKv();
    const kv = watchWrites(inner);
    await expect(kv.put('limit:a', 1, 1000)).rejects.toThrow();
    expect(kv.writeError).toMatch(/QuotaExceeded/);
    inner.failing = false;
    await kv.put('describe:x', 1, 1000);
    await kv.delete('limit:a');
    await kv.putBlob('gibs-tile:t', new Uint8Array(1), 1000);
    expect(kv.writeError).toMatch(/QuotaExceeded/);
    await kv.put('limit:b', 1, 1000);
    expect(kv.writeError).toBeUndefined();
  });
});
