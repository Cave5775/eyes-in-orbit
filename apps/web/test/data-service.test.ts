import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MPCORB_SAMPLE, readContainer } from '@eio/core';
import { bodies } from '../src/engine/connectors/bodies';
import { createLaunchlibrary } from '../src/engine/connectors/launchlibrary';
import { createMinorPlanets } from '../src/engine/connectors/minor-planets';
import { inProcessLock } from '../src/engine/net/lock';
import { MemoryKv } from '../src/engine/store';
import { RPC_METHODS, type FromWorker, type RpcMethod, type ToWorker, type WorkerEvent } from '../src/workers/data.protocol';
import { createDataService, type DataService, type DataServiceOptions } from '../src/workers/data.service';

const ll2 = () => JSON.parse(readFileSync(new URL('./fixtures/ll2-launch.json', import.meta.url), 'utf8'));
const LAUNCH_ID = 'f6af629d-39b5-4f86-bc0c-f8776444a858';
const DAY = 86_400_000;

/** a service on a memory store with a fake network, and a way to call it like the page does */
function harness(over: Partial<DataServiceOptions> & { postHook?: (msg: FromWorker) => void } = {}) {
  const posted: { msg: FromWorker; transfer?: Transferable[] }[] = [];
  const kv = over.kv ?? new MemoryKv();
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ results: [ll2()] }), { status: 200 }));
  const service: DataService = createDataService({
    kv, fetch: over.fetch ?? fetchMock, withLock: inProcessLock(), jitterMs: 0,
    storage: { persisted: async () => true, estimate: async () => ({ usage: 1234, quota: 5_000_000 }) },
    connectors: ({ credentials }) => [bodies, createLaunchlibrary(credentials)],
    ...over,
    post: (msg, transfer) => { over.postHook?.(msg); posted.push({ msg, transfer }); },
  });
  let n = 0;
  const rpc = async (method: RpcMethod, ...args: unknown[]): Promise<any> => {
    const id = ++n;
    service.handle({ kind: 'rpc', id, method, args } satisfies ToWorker);
    for (let i = 0; i < 400; i++) {
      const r = posted.find((p) => p.msg.kind === 'result' && p.msg.id === id)?.msg;
      if (r && r.kind === 'result') {
        if (!r.ok) throw Object.assign(new Error(r.error.message), r.error);
        return r.value;
      }
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`no answer to ${method}`);
  };
  const events = (): WorkerEvent[] => posted.flatMap((p) => (p.msg.kind === 'event' ? [p.msg.msg] : []));
  return { service, posted, kv, fetchMock, rpc, events };
}

describe('data worker protocol', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-22T20:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('answers the Api methods from the engine after the first poll', async () => {
    const h = harness();
    await h.service.ready;
    await vi.advanceTimersByTimeAsync(4000); // the Launch Library connector's first run (two requests, spaced by the limiter)
    const launches = await h.rpc('launches');
    expect(launches).toHaveLength(1);
    expect(launches[0].id).toBe(LAUNCH_ID);

    const page = await h.rpc('entities', undefined, { offset: 0, limit: 5 });
    expect(page.entities.length).toBeGreaterThan(0);
    expect(page.total).toBeGreaterThan(5); // bodies plus the launch entities
    expect((await h.rpc('search', 'earth', 3))[0]).toMatchObject({ id: expect.any(String) });
    const match = await h.rpc('match', 'starlink');
    expect(match).toMatchObject({ q: 'starlink', truncated: false });
    expect(match.ids.some((id: string) => id.startsWith('launch-'))).toBe(true);

    const health = await h.rpc('health');
    expect(health.connectors.find((c: { id: string }) => c.id === 'launchlibrary')).toMatchObject({ status: 'ok' });
    expect(health.entityCount).toBe(page.total);
    expect(health.storage).toEqual({ persistent: false, persisted: true, usageBytes: 1234, quotaBytes: 5_000_000 });

    expect(await h.rpc('ascent', LAUNCH_ID)).toMatchObject({ launchId: expect.anything() });
    expect(await h.rpc('ascent', 'no-such-launch')).toBeNull();
    expect(await h.rpc('traverse', 'no-such-rover')).toBeNull();
    expect(await h.rpc('minorPlanetIndex')).toBeNull();
    await expect(h.rpc('describe', 'no-such-entity')).rejects.toThrow(/unknown entity/);
    await expect(h.rpc('archiveImages', 'x', '../bad')).rejects.toThrow(/required/);
    await h.service.stop();
  });

  it('re-reads persisted() with the estimate, and a worker cannot ask for persist at all', async () => {
    let granted = false;
    const storage = { persisted: async () => granted, estimate: async () => ({ usage: 1, quota: 2 }) };
    const h = harness({ storage });
    await h.service.ready;
    expect((await h.rpc('health')).storage.persisted).toBe(false);
    granted = true; // the page's grant arrives after the worker started
    expect((await h.rpc('health')).storage.persisted).toBe(true);
    // @ts-expect-error a worker is never handed persist(): the option type leaves it out
    const withPersist: DataServiceOptions['storage'] = { ...storage, persist: async () => true };
    expect(withPersist).toBeDefined();
    await h.service.stop();
  });

  it('keeps polling when every storage write fails, and reports it as the storage error', async () => {
    class Full extends MemoryKv {
      override async put(): Promise<void> { throw new DOMException('full', 'QuotaExceededError'); }
      override async putBlob(): Promise<void> { throw new DOMException('full', 'QuotaExceededError'); }
    }
    const h = harness({ kv: new Full() });
    await h.service.ready;
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.fetchMock).toHaveBeenCalled(); // the limiter's state could not be written, the request went out anyway
    expect(await h.rpc('launches')).toHaveLength(1);
    expect((await h.rpc('health')).storage.error).toMatch(/QuotaExceeded/);
    await h.service.stop();
  });

  it('rejects unknown methods and offers no way to write or clear telemetry', async () => {
    const h = harness();
    await expect(h.rpc('ingestTelemetry' as RpcMethod, 'x', {})).rejects.toThrow(/unknown method/);
    expect(RPC_METHODS.filter((m) => /ingest|telemetry/i.test(m))).toEqual([]);
    await h.service.stop();
  });

  it('on start sends hello, health, launches and the minor-planet state, then pushes changes', async () => {
    const h = harness();
    await h.service.ready;
    await vi.advanceTimersByTimeAsync(4000);
    h.service.handle({ kind: 'start' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.events().map((e) => e.type).slice(0, 4)).toEqual(['hello', 'health', 'launches', 'minorPlanets']);
    const hello = h.events()[0] as Extract<WorkerEvent, { type: 'hello' }>;
    expect(hello.entityCount).toBeGreaterThan(0);

    // the topic gate: nothing for `iss` until subscribed, and the subscription list is bounded
    const before = h.events().length;
    h.service.handle({ kind: 'client', msg: { op: 'subscribe', topics: ['iss'] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.events().length).toBe(before); // no fix yet, so nothing to replay
    h.service.handle({ kind: 'stop' });
    await h.service.stop();
  });

  it('throttles health pushes to one per 2 s', async () => {
    const h = harness();
    await h.service.ready;
    h.service.handle({ kind: 'start' });
    await vi.advanceTimersByTimeAsync(0);
    const healthCount = () => h.events().filter((e) => e.type === 'health').length;
    const first = healthCount();
    await vi.advanceTimersByTimeAsync(1500); // the connector's run ends: health changes
    expect(healthCount()).toBe(first); // held back by the throttle
    await vi.advanceTimersByTimeAsync(2100);
    expect(healthCount()).toBe(first + 1);
    await h.service.stop();
  });

  it('keeps credentials write-only and clears them all', async () => {
    const h = harness();
    const after = await h.rpc('saveCredentials', { ll2Token: 'secret-token-123', spacetrackUser: 'me@example.org' });
    expect(JSON.stringify(after)).not.toContain('secret-token-123');
    expect(after.find((c: { key: string }) => c.key === 'll2Token')).toMatchObject({ set: true, secret: true });
    expect(after.find((c: { key: string }) => c.key === 'spacetrackUser')).toMatchObject({ set: true, value: 'me@example.org' });
    expect((await h.kv.get('credential:ll2Token'))?.value).toBe('secret-token-123'); // stored in the browser store, as the UI warns
    await expect(h.rpc('saveCredentials', { nonsense: 'x' })).rejects.toThrow(/unknown credential/);
    const cleared = await h.rpc('clearCredentials');
    expect(cleared.every((c: { set: boolean }) => !c.set)).toBe(true);
    expect(await h.kv.get('credential:ll2Token')).toBeUndefined();
    await h.service.stop();
  });

  it('serves every connector last cached data before any request goes out (offline reload)', async () => {
    const kv = new MemoryKv();
    // a cache from an earlier visit: a day old, long past its TTL
    await kv.put('ll2:upcoming', [ll2()], 5 * 60_000, Date.now() - DAY);
    await kv.put('ll2:previous', [], 5 * 60_000, Date.now() - DAY);
    const offline = vi.fn<typeof fetch>(async () => { throw new TypeError('Failed to fetch'); });
    const h = harness({ kv, fetch: offline });
    await h.service.ready; // the engine is up, no timer has fired yet
    expect(offline).not.toHaveBeenCalled();
    const launches = await h.rpc('launches');
    expect(launches.map((l: { id: string }) => l.id)).toEqual([LAUNCH_ID]);
    expect((await h.rpc('entities')).entities.some((e: { id: string }) => e.id === `launch-${LAUNCH_ID}`)).toBe(true);
    // the pass changed nothing in the store: no failure, gate or block was recorded for a row that merely was old
    expect((await kv.list('backoff:')).length).toBe(0);
    expect((await kv.get('ll2:upcoming'))?.fetchedAt).toBe(Date.now() - DAY);
    // the real run still goes out afterwards and its failure leaves the cached data in place
    await vi.advanceTimersByTimeAsync(1500);
    expect(offline).toHaveBeenCalled();
    expect(await h.rpc('launches')).toHaveLength(1);
    await h.service.stop();
  });
});

describe('minor planets are opt-in', () => {
  const GZ = gzipSync(Buffer.from(MPCORB_SAMPLE, 'latin1'));
  const mpFetch = (log: string[]) => vi.fn<typeof fetch>(async (input, init) => {
    log.push(`${init?.method ?? 'GET'} ${String(input)}`);
    if (init?.method === 'HEAD') return new Response(null, { headers: { 'last-modified': 'Tue, 17 Nov 2026 13:09:02 GMT' } });
    return new Response(GZ, { headers: { 'last-modified': 'Tue, 17 Nov 2026 13:09:02 GMT' } });
  });
  const harnessMp = (fetchMock: typeof fetch) => {
    vi.useRealTimers();
    return harness({ fetch: fetchMock, minOrbits: 10, connectors: ({ withLock }) => [createMinorPlanets({ withLock, fetch: fetchMock, minOrbits: 10 })] });
  };

  it('serves a body map as a handed-over buffer, streamed once and then from the store; a body without a map is null', async () => {
    const jpeg = new Uint8Array(200_000).fill(3);
    jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 4, 0, 4, 0, 3], 0); // 1024 x 1024 is narrow for the Earth but the Moon wants 1000
    const urls: string[] = [];
    const h = harness({ fetch: (async (u: RequestInfo | URL) => { urls.push(String(u)); return new Response(jpeg, { status: 200 }); }) as typeof fetch });
    await h.service.ready;
    expect(RPC_METHODS).toContain('bodyTexture');
    expect(await h.rpc('bodyTexture', 'SATURN')).toBeNull();
    const a: ArrayBuffer = await h.rpc('bodyTexture', 'MOON');
    expect(new Uint8Array(a).length).toBe(200_000);
    expect(h.posted.at(-1)!.transfer).toEqual([a]); // zero-copy hand-over
    expect(urls).toEqual(['https://threejs.org/examples/textures/planets/moon_1024.jpg']);
    expect((await h.kv.blobInfo('texture:v1:MOON'))?.bytes).toBe(200_000);
    expect(new Uint8Array(await h.rpc('bodyTexture', 'MOON')).length).toBe(200_000);
    expect(urls).toHaveLength(1);
    // two calls at once: each answer owns its buffer (the first transfer must not detach the second's)
    const [x, y]: ArrayBuffer[] = await Promise.all([h.rpc('bodyTexture', 'MOON'), h.rpc('bodyTexture', 'MOON')]);
    expect(x).not.toBe(y);
    const sent = h.posted.filter((p) => p.msg.kind === 'result' && p.transfer?.length).slice(-2);
    expect(sent).toHaveLength(2);
    expect(sent[0].transfer![0]).not.toBe(sent[1].transfer![0]);
    for (const p of sent) expect((p.msg as { value: unknown }).value).toBe(p.transfer![0]);
    await h.service.stop();
  });

  it('downloads nothing at startup, only when asked; chunks are handed over as buffers', async () => {
    const log: string[] = [];
    const h = harnessMp(mpFetch(log));
    await h.service.ready;
    expect(await h.rpc('minorPlanetsStatus')).toEqual({ state: 'none' });
    expect(log).toEqual([]);

    h.service.handle({ kind: 'start' });
    const status = await h.rpc('minorPlanetsDownload');
    expect(status).toMatchObject({ state: 'ready', count: 20 });
    expect(log.some((l) => l.startsWith('GET'))).toBe(true);
    const phases = h.events().flatMap((e) => (e.type === 'minorPlanets' && e.status.state === 'downloading' ? [e.status.phase] : []));
    expect(phases.filter((p, i) => p !== phases[i - 1])).toEqual(['downloading', 'storing']);
    expect(h.events().at(-1)).toMatchObject({ type: 'minorPlanets', status: { state: 'ready', count: 20 } });

    const index = await h.rpc('minorPlanetIndex');
    expect(index).toMatchObject({ count: 20, chunks: [{ chunk: 0, count: 20 }] });
    const chunk: Uint8Array = await h.rpc('minorPlanetChunk', 0);
    expect(readContainer(chunk).count).toBe(20);
    const sent = h.posted.at(-1)!;
    expect(sent.transfer).toEqual([chunk.buffer]); // zero-copy hand-over
    await expect(h.rpc('minorPlanetChunk', 9)).rejects.toThrow(/not stored/);

    // fresh data is left alone by a plain request, and a second ask does not download again
    const gets = log.filter((l) => l.startsWith('GET')).length;
    expect(await h.rpc('minorPlanetsDownload')).toMatchObject({ state: 'ready' });
    expect(log.filter((l) => l.startsWith('GET')).length).toBe(gets);
    await h.service.stop();
  });

  it('turning the layer off aborts a download in flight and keeps the state as it was', async () => {
    let signal: AbortSignal | undefined;
    const hang = vi.fn<typeof fetch>(async (_u, init) => {
      signal = init?.signal ?? undefined;
      if (init?.method === 'HEAD') return new Response(null);
      return new Response(new ReadableStream({ start(c) { init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason)); } }));
    });
    const h = harnessMp(hang);
    await h.service.ready;
    const download = h.rpc('minorPlanetsDownload');
    for (let i = 0; i < 50 && !signal; i++) await new Promise((r) => setTimeout(r, 5));
    expect(signal).toBeDefined();
    expect(await h.rpc('minorPlanetsStatus')).toMatchObject({ state: 'downloading' });
    await h.rpc('minorPlanetsCancel');
    expect(await download).toEqual({ state: 'none' }); // aborted, not failed
    expect(signal!.aborted).toBe(true);
    await h.service.stop();
  });
});

describe('data worker robustness', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-22T20:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('marks what the cache pass showed as cached, until a real run replaces it', async () => {
    const kv = new MemoryKv();
    await kv.put('ll2:upcoming', [ll2()], 5 * 60_000, Date.now() - DAY);
    await kv.put('ll2:previous', [], 5 * 60_000, Date.now() - DAY);
    const h = harness({ kv });
    await h.service.ready;
    const before = (await h.rpc('health')).connectors.find((c: { id: string }) => c.id === 'launchlibrary');
    expect(before).toMatchObject({ fromCache: true, note: expect.stringMatching(/last cached/), runs: 0 });
    await vi.advanceTimersByTimeAsync(4000);
    const after = (await h.rpc('health')).connectors.find((c: { id: string }) => c.id === 'launchlibrary');
    expect(after).toMatchObject({ status: 'ok', fromCache: false });
    expect(after.note).toBeUndefined();
    await h.service.stop();
  });

  it('a payload that cannot be cloned does not escape into the hub listener', async () => {
    let throwing = false;
    const h = harness({
      postHook: (msg) => {
        if (throwing && msg.kind === 'event' && msg.msg.type === 'launches') throw new DOMException('could not be cloned', 'DataCloneError');
      },
    });
    await h.service.ready;
    h.service.handle({ kind: 'start' });
    await vi.advanceTimersByTimeAsync(0);
    throwing = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(4000); // the run sets the launches: the listener's post throws
    expect((await h.rpc('health')).connectors.find((c: { id: string }) => c.id === 'launchlibrary')).toMatchObject({ status: 'ok' });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not send launches/));
    warn.mockRestore();
    await h.service.stop();
  });

  it('tells the other tabs which connectors a saved credential concerns, never its value, and acts on their messages', async () => {
    const kv = new MemoryKv();
    const sent: unknown[] = [];
    const channels: { onmessage: ((ev: { data: unknown }) => void) | null }[] = [];
    const channel = (name: string) => {
      expect(name).toBe('eio:credentials');
      const c = { onmessage: null as ((ev: { data: unknown }) => void) | null, postMessage: (m: unknown) => void sent.push(m), close: () => undefined };
      channels.push(c);
      return c;
    };
    const a = harness({ kv, channel, connectors: () => [] });
    const b = harness({ kv, channel, connectors: () => [] });
    await a.service.ready; await b.service.ready;
    const discos = async (h: typeof a) => (await h.rpc('health')).connectors.find((c: { id: string }) => c.id === 'discos').status;
    expect(await discos(b)).toBe('stub');
    await a.rpc('saveCredentials', { discosToken: 'tok-very-secret' });
    expect(sent).toEqual([{ connectors: ['discos'] }]);
    expect(JSON.stringify(sent)).not.toContain('tok-very-secret');
    channels[1].onmessage!({ data: sent[0] }); // what the browser delivers to the other tab's channel
    await vi.advanceTimersByTimeAsync(0);
    expect(await discos(b)).toBe('idle'); // its DISCOS feed noticed the token without a reload
    channels[1].onmessage!({ data: { connectors: 'nonsense' } }); // garbage is ignored
    await a.service.stop(); await b.service.stop();
  });
});

describe('minor-planet toggle off and on again', () => {
  const GZ = gzipSync(Buffer.from(MPCORB_SAMPLE, 'latin1'));

  it('a download requested while the previous one is still aborting starts fresh instead of joining it', async () => {
    vi.useRealTimers();
    let gets = 0;
    const f = vi.fn<typeof fetch>(async (_u, init) => {
      if (init?.method === 'HEAD') return new Response(null);
      if (gets++ === 0) return new Response(new ReadableStream({ start(c) { init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason)); } }));
      return new Response(GZ, { headers: { 'last-modified': 'Tue, 17 Nov 2026 13:09:02 GMT' } });
    });
    const h = harness({ fetch: f, minOrbits: 10, limits: {}, connectors: () => [] });
    await h.service.ready;
    const first = h.rpc('minorPlanetsDownload');
    for (let i = 0; i < 50 && gets === 0; i++) await new Promise((r) => setTimeout(r, 5));
    await h.rpc('minorPlanetsCancel');
    const second = await h.rpc('minorPlanetsDownload'); // asked at once, before the abort has finished
    expect(await first).toEqual({ state: 'none' });
    expect(second).toMatchObject({ state: 'ready', count: 20 });
    expect(gets).toBe(2);
    await h.service.stop();
  });
});

describe('close-up tiles', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-03T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('answers a tile from the store after one download, hands the bytes over and refuses an unknown tile', async () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
    const get = vi.fn<typeof fetch>(async (url) => (String(url).includes('gibs.earthdata') ? new Response(jpeg, { status: 200 }) : new Response('{}', { status: 200 })));
    const h = harness({ fetch: get });
    await h.service.ready;
    const ref = { kind: 'gibs', z: 4, x: 17, y: 4 };
    const first = await h.rpc('tile', ref);
    expect(first.type).toBe('image/jpeg');
    expect(Array.from(first.bytes)).toEqual(Array.from(jpeg));
    expect(h.posted.at(-1)!.transfer).toEqual([first.bytes.buffer]); // handed over, not copied
    const tileCalls = () => get.mock.calls.filter(([u]) => String(u).includes('gibs.earthdata')).length;
    expect(tileCalls()).toBe(1);
    await h.rpc('tile', ref); // from the blob store
    expect(tileCalls()).toBe(1);
    await expect(h.rpc('tile', { kind: 'gibs', z: 1, x: 0, y: 0 })).rejects.toThrow(/not a tile/);
    await h.service.stop();
  });
});
