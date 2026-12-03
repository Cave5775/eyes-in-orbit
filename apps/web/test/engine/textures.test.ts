import { describe, expect, it, vi } from 'vitest';
import { Limiter } from '../../src/engine/net/limiter';
import { LIMITS, sourceForUrl, type SourceLimit } from '../../src/engine/net/limits';
import { MemoryKv } from '../../src/engine/store';
import {
  EARTH_MAP_WIDTH, FAILED_RETRY_MS, GIBS_BASEMAP_LAYER, TEXTURE_SOURCES, TEXTURE_TTL_MS, TextureService, gibsBaseMapUrl, jpegSize, textureKey,
  textureProblem, usgsUrl, type TextureSource,
} from '../../src/engine/textures';

const T0 = Date.parse('2026-12-01T10:00:00Z');
const MIN = 60_000;

/** A JPEG-shaped byte array: SOI, a baseline start-of-frame of `w` x `h`, then filler up to `size` bytes. */
function fakeJpeg(w: number, h: number, size: number, fill = 7): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(size).fill(fill);
  b.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3], 0);
  return b;
}
const params = (url: string) => new URL(url).searchParams;

describe('source table and URL builders', () => {
  it('USGS: one map file and layer, the whole globe (-180..180 east, 90 S..90 N), twice as wide as high', () => {
    const q = params(usgsUrl('jupiter/io_simp_cyl.map', 'SSI_VGR_color', 2048));
    expect(new URL(usgsUrl('x/y.map', 'L', 2048)).origin + new URL(usgsUrl('x/y.map', 'L', 2048)).pathname).toBe('https://planetarymaps.usgs.gov/cgi-bin/mapserv');
    expect(Object.fromEntries(q)).toEqual({
      map: '/maps/jupiter/io_simp_cyl.map', SERVICE: 'WMS', VERSION: '1.1.1', REQUEST: 'GetMap', LAYERS: 'SSI_VGR_color', STYLES: '',
      FORMAT: 'image/jpeg', SRS: 'EPSG:4326', BBOX: '-180,-90,180,90', WIDTH: '2048', HEIGHT: '1024',
    });
  });

  it('every USGS source asks for the whole globe at 2048 px (Mars at 4096 then 2048), with a layer ladder where the notes name one', () => {
    for (const [id, s] of Object.entries(TEXTURE_SOURCES)) {
      if (s.source !== 'usgs-maps') continue;
      for (const url of s.urls) {
        const q = params(url);
        expect(q.get('BBOX'), id).toBe('-180,-90,180,90');
        expect(Number(q.get('WIDTH')), id).toBe(2 * Number(q.get('HEIGHT')));
        expect(q.get('map'), id).toMatch(/^\/maps\/[a-z_]+\/[a-z_]+_simp_cyl\.map$/);
      }
    }
    expect(TEXTURE_SOURCES.MARS.urls.map((u) => params(u).get('WIDTH'))).toEqual(['4096', '2048']);
    expect(TEXTURE_SOURCES.MARS.urls.every((u) => params(u).get('LAYERS') === 'MDIM21_color')).toBe(true);
    expect(TEXTURE_SOURCES.IO.urls.map((u) => params(u).get('LAYERS'))).toEqual(['SSI_VGR_color', 'SSI_color']);
    expect(params(TEXTURE_SOURCES.CERES.urls[0]).get('map')).toBe('/maps/asteroid_belt/ceres_simp_cyl.map');
  });

  it('the Earth base map is ONE GIBS GetMap of the Blue Marble shaded relief at 8192 x 4096 (no stitching needed: the server has no cap at that size)', () => {
    expect(TEXTURE_SOURCES.EARTH.urls).toEqual([gibsBaseMapUrl()]);
    const url = gibsBaseMapUrl();
    expect(url.startsWith('https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?')).toBe(true);
    expect(Object.fromEntries(params(url))).toEqual({
      SERVICE: 'WMS', REQUEST: 'GetMap', VERSION: '1.1.1', LAYERS: GIBS_BASEMAP_LAYER, STYLES: '', FORMAT: 'image/jpeg', SRS: 'EPSG:4326',
      WIDTH: '8192', HEIGHT: '4096', BBOX: '-180,-90,180,90',
    });
    expect(EARTH_MAP_WIDTH).toBe(8192);
    expect(GIBS_BASEMAP_LAYER).toBe('BlueMarble_ShadedRelief_Bathymetry'); // the close-up tiles' layer, so the colours match
  });

  it('every source names a limiter source that has a limit, and a URL host the host table sends to that source (the Earth has its own)', () => {
    for (const [id, s] of Object.entries(TEXTURE_SOURCES)) {
      expect(LIMITS[s.source], id).toBeDefined();
      expect(LIMITS[s.source].policy.length, id).toBeGreaterThan(5);
      for (const url of s.urls) {
        if (id === 'EARTH') expect(sourceForUrl(url)).toBe('gibs'); // same host as the tiles, but this request counts against 'gibs-basemap'
        else expect(sourceForUrl(url), `${id} ${url}`).toBe(s.source);
        expect(url.startsWith('https://'), id).toBe(true);
      }
    }
    expect(new Set(Object.values(TEXTURE_SOURCES).map((s) => s.source))).toEqual(new Set(['usgs-maps', 'wikimedia-upload', 'threejs', 'gibs-basemap']));
  });

  it('knows the 18 USGS/Wikimedia bodies of the table plus the Earth and the Moon', () => {
    expect(Object.keys(TEXTURE_SOURCES)).toHaveLength(21);
    expect(TEXTURE_SOURCES.JUPITER.source).toBe('wikimedia-upload');
    expect(TEXTURE_SOURCES.MOON.source).toBe('threejs');
  });
});

describe('what counts as the map', () => {
  it('reads the size from the start-of-frame marker', () => {
    expect(jpegSize(fakeJpeg(8192, 4096, 100))).toEqual({ w: 8192, h: 4096 });
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 1, 2, 3]))).toBeNull();
  });

  it('refuses an error page, a PNG, a small file and a narrow image, and accepts the real thing', () => {
    const src = { minBytes: 1000, minWidth: 2000 };
    expect(textureProblem(new TextureEncoder().encode('<?xml version="1.0"?><ServiceExceptionReport>'), src)).toMatch(/not a JPEG/);
    expect(textureProblem(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]), src)).toMatch(/not a JPEG/);
    expect(textureProblem(fakeJpeg(2048, 1024, 500), src)).toMatch(/only 0 KiB/);
    expect(textureProblem(fakeJpeg(1280, 640, 5000), src)).toMatch(/1280 x 640.*preview/);
    expect(textureProblem(fakeJpeg(2048, 1024, 5000), src)).toBeNull();
  });
});
class TextureEncoder extends TextEncoder {}

describe('TextureService (engine store + guarded fetch)', () => {
  const SRC: TextureSource = { source: 'usgs-maps', urls: ['https://planetarymaps.usgs.gov/a', 'https://planetarymaps.usgs.gov/b'], minBytes: 1000, minWidth: 1500 };
  const good = () => fakeJpeg(2048, 1024, 4000);
  const NOLIMIT: Record<string, SourceLimit> = { 'usgs-maps': { label: 'usgs', policy: 'test', minSpacingMs: 0 } };

  function setup(opts: { fetch?: typeof fetch; limits?: Record<string, SourceLimit>; offline?: boolean } = {}) {
    let t = T0;
    const store = new MemoryKv();
    const urls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      urls.push(String(input));
      return new Response(good(), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    });
    const limiter = new Limiter(store, { limits: opts.limits ?? NOLIMIT, now: () => t, sleep: async (ms) => { t += ms; } });
    const svc = new TextureService({ store, limiter, fetch: opts.fetch ?? fetchMock, offline: opts.offline, now: () => t, sources: { IO: SRC } });
    return { svc, store, fetchMock, urls, limiter, advance: (ms: number) => { t += ms; }, now: () => t };
  }

  it('streams the map once, keeps the bytes as one blob row for 180 days, and a second call makes no request', async () => {
    const h = setup();
    const a = await h.svc.get('IO');
    expect(a).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(a!)).toEqual(good());
    expect(h.urls).toEqual(['https://planetarymaps.usgs.gov/a']);
    expect(h.fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal); // the 90 s cut, started when the request is sent
    expect(await h.store.blobInfo(textureKey('IO'))).toEqual({ fetchedAt: T0, ttlMs: TEXTURE_TTL_MS, bytes: 4000 });
    expect(TEXTURE_TTL_MS).toBe(180 * 86_400_000);
    expect(textureKey('IO')).toBe('texture:v1:IO');

    h.advance(60 * 86_400_000);
    const b = await h.svc.get('IO');
    expect(new Uint8Array(b!)).toEqual(good());
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(b).not.toBe(a); // each caller gets its own buffer (it is transferred to the page)
    // detaching one (the transfer) leaves the stored row intact
    structuredClone(a, { transfer: [a!] });
    expect(new Uint8Array((await h.svc.get('IO'))!).length).toBe(4000);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('two callers at once share one request', async () => {
    const h = setup();
    const [a, b] = await Promise.all([h.svc.get('IO'), h.svc.get('IO')]);
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes lazily after the TTL, and a failed refresh serves the old map', async () => {
    const h = setup();
    await h.svc.get('IO');
    h.advance(TEXTURE_TTL_MS + 1);
    const newer = fakeJpeg(2048, 1024, 5000, 9);
    h.fetchMock.mockImplementationOnce(async () => new Response(newer, { status: 200 }));
    // the stale map is served at once; the refresh runs in the background and the next call has the new one
    expect(new Uint8Array((await h.svc.get('IO'))!)).toEqual(good());
    await vi.waitFor(async () => expect((await h.store.blobInfo(textureKey('IO')))?.fetchedAt).toBe(h.now()));
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    expect(new Uint8Array((await h.svc.get('IO'))!)).toEqual(newer);
    expect(h.fetchMock).toHaveBeenCalledTimes(2);

    h.advance(TEXTURE_TTL_MS + 1);
    h.fetchMock.mockImplementationOnce(async () => new Response('busy', { status: 503 })).mockImplementationOnce(async () => new Response('busy', { status: 503 }));
    expect(new Uint8Array((await h.svc.get('IO'))!)).toEqual(newer); // stale copy, never null
    await vi.waitFor(() => expect(h.fetchMock).toHaveBeenCalledTimes(4)); // both rungs tried in the background
    expect(new Uint8Array((await h.svc.get('IO'))!)).toEqual(newer); // and the guard time keeps the next call from trying again
    expect(h.fetchMock).toHaveBeenCalledTimes(4);
  });

  it('overlapping callers each get their own buffer: transferring one leaves the others usable', async () => {
    const h = setup();
    const [a, b, c] = await Promise.all([h.svc.get('IO'), h.svc.get('IO'), h.svc.get('IO')]);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(new Set([a, b, c]).size).toBe(3);
    structuredClone(a, { transfer: [a!] }); // what the worker's postMessage does
    expect(a!.byteLength).toBe(0);
    expect(new Uint8Array(b!)).toEqual(good());
    structuredClone(b, { transfer: [b!] });
    expect(new Uint8Array(c!)).toEqual(good());
  });

  it('one body failing with a 500 does not block the other maps of the source (a 500 is not a source-level backoff; a network error or 503 is)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const other: TextureSource = { ...SRC, urls: ['https://planetarymaps.usgs.gov/other'] };
    const f = vi.fn<typeof fetch>(async (u) => (String(u).endsWith('/other') ? new Response(good(), { status: 200 }) : new Response('boom', { status: 500 })));
    let t = T0;
    const store = new MemoryKv();
    const limiter = new Limiter(store, { limits: LIMITS, now: () => t, sleep: async (ms) => { t += ms; } });
    const svc = new TextureService({ store, limiter, fetch: f, now: () => t, sources: { IO: SRC, EUROPA: other } });
    expect(await svc.get('IO')).toBeNull();
    expect(await limiter.tryAcquire('usgs-maps', 'demand')).toMatchObject({ limited: true, kind: 'spacing' }); // only the 1.5 s gap, no block
    expect(await svc.get('EUROPA')).toBeTruthy();
    for (let i = 0; i < 4; i++) { // repeated 500s of one body never build a block either
      t += FAILED_RETRY_MS + 1;
      expect(await svc.get('IO')).toBeNull();
    }
    expect(await svc.get('EUROPA')).toBeTruthy();
    const s = await limiter.state('usgs-maps');
    expect(s.blockedUntil).toBeUndefined();
    info.mockRestore();
  });

  it('a store that cannot write keeps the map for the session: a second call does not download again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = setup();
    vi.spyOn(h.store, 'putBlob').mockRejectedValue(new Error('quota'));
    expect(await h.svc.get('IO')).toBeTruthy();
    expect(await h.svc.get('IO')).toBeTruthy();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('tries the next rung when one answers an error page or a preview, and stops at the first good one', async () => {
    const h = setup();
    h.fetchMock.mockImplementationOnce(async (u) => { h.urls.push(String(u)); return new Response('<ServiceExceptionReport/>', { status: 200 }); });
    expect(await h.svc.get('IO')).toBeTruthy();
    expect(h.urls).toEqual(['https://planetarymaps.usgs.gov/a', 'https://planetarymaps.usgs.gov/b']);
  });

  it('a failure returns null, is not retried by a caller that keeps asking, and is tried again after the guard time (never a loop)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const h = setup({ fetch: vi.fn<typeof fetch>(async () => new Response('nope', { status: 404 })) });
    expect(await h.svc.get('IO')).toBeNull();
    const asked = (h.svc as unknown as { o: { fetch: ReturnType<typeof vi.fn> } }).o.fetch.mock.calls.length;
    expect(asked).toBe(2); // both rungs once
    for (let i = 0; i < 5; i++) expect(await h.svc.get('IO')).toBeNull();
    expect((h.svc as unknown as { o: { fetch: ReturnType<typeof vi.fn> } }).o.fetch.mock.calls.length).toBe(2);
    expect(await h.store.blobInfo(textureKey('IO'))).toBeUndefined(); // nothing stored for a failure
    h.advance(FAILED_RETRY_MS + 1);
    expect(await h.svc.get('IO')).toBeNull();
    expect((h.svc as unknown as { o: { fetch: ReturnType<typeof vi.fn> } }).o.fetch.mock.calls.length).toBe(4);
    info.mockRestore();
  });

  it('a network error (TypeError) stops the ladder and the limiter backs the source off, so even after the guard time nothing is sent while blocked', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const limits: Record<string, SourceLimit> = { 'usgs-maps': { label: 'usgs', policy: 'test', minSpacingMs: 0, backoff: { baseMs: 30 * MIN, maxMs: 60 * MIN } } };
    const fail = vi.fn<typeof fetch>(async () => { throw new TypeError('Failed to fetch'); });
    const h = setup({ fetch: fail, limits });
    expect(await h.svc.get('IO')).toBeNull();
    expect(fail).toHaveBeenCalledTimes(1); // the second rung is on the same network: not tried
    h.advance(FAILED_RETRY_MS + 1); // 10 min: our guard is over, the limiter's 30 min backoff is not
    expect(await h.svc.get('IO')).toBeNull();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(await h.limiter.tryAcquire('usgs-maps', 'demand')).toMatchObject({ limited: true, blockKind: 'failure' });
    info.mockRestore();
  });

  it('a limited source sends nothing and gives null', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const h = setup({ limits: { 'usgs-maps': { label: 'usgs', policy: 'test', minSpacingMs: 0, perHour: 1 } } });
    expect(await h.svc.get('IO')).toBeTruthy();
    await h.store.deleteBlob(textureKey('IO')); // as if it had been evicted
    h.advance(1000);
    expect(await h.svc.get('IO')).toBeNull(); // hourly cap reached
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    info.mockRestore();
  });

  it('offline serves what is stored (even a stale copy) and never touches the network; unknown bodies have no map', async () => {
    const h = setup({ offline: true });
    expect(await h.svc.get('IO')).toBeNull();
    await h.store.putBlob(textureKey('IO'), good(), 1000, T0 - 10_000_000);
    expect(new Uint8Array((await h.svc.get('IO'))!)).toEqual(good());
    expect(await h.svc.get('SATURN')).toBeNull();
    expect(await h.svc.get('__proto__')).toBeNull();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('the preview is one unstored request, only while the real map is not stored; the Earth has one (2048 x 1024 of the same layer)', async () => {
    const q = params(TEXTURE_SOURCES.EARTH.preview!.url);
    expect([q.get('WIDTH'), q.get('HEIGHT'), q.get('LAYERS'), q.get('BBOX')]).toEqual(['2048', '1024', GIBS_BASEMAP_LAYER, '-180,-90,180,90']);
    const small = { ...SRC, preview: { url: 'https://planetarymaps.usgs.gov/small', minBytes: 1000, minWidth: 1500 } };
    const h = setup();
    const svc = new TextureService({ store: h.store, limiter: h.limiter, fetch: h.fetchMock, now: h.now, sources: { IO: small, MARS: SRC } });
    expect(await svc.preview('MARS')).toBeNull(); // no preview for it
    expect(new Uint8Array((await svc.preview('IO'))!)).toEqual(good());
    expect(h.urls).toEqual(['https://planetarymaps.usgs.gov/small']);
    expect(await h.store.blobInfo(textureKey('IO'))).toBeUndefined(); // never stored: one storage format
    await svc.get('IO');
    expect(await svc.preview('IO')).toBeNull(); // the real map is stored: the caller asks for that
    expect(h.urls).toHaveLength(2);
  });

  it('a store that cannot write still serves the map that was just paid for', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = setup();
    vi.spyOn(h.store, 'putBlob').mockRejectedValue(new Error('quota'));
    expect(await h.svc.get('IO')).toBeTruthy();
    warn.mockRestore();
  });
});
