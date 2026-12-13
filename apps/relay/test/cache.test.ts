import { describe, expect, it } from 'vitest';
import { createMemoryCache, type CachedAnswer } from '../src/cache';
import { ALLOW_LIST, createRelay, matchAllowed, type FetchLike, type RelayOptions } from '../src/handler';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 13, 10, 0, 0);

/** a relay with a fake clock and sleep (sleeping advances the clock) and a scripted upstream; every upstream call is recorded */
function setup(answer: (url: string, init: RequestInit | undefined, n: number) => Response | Promise<Response>, opts: Partial<RelayOptions> = {}) {
  const clock = { t: T0 };
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const f: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: init?.body == null ? '' : typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array) });
    return answer(url, init, calls.length);
  };
  const relay = createRelay({ fetch: f, now: () => clock.t, sleep: async (ms) => void (clock.t += ms), ...opts });
  return { relay, calls, clock };
}

const rel = (u: string) => `http://app.test/relay?url=${encodeURIComponent(u)}`;
const get = (u: string, init?: RequestInit) => new Request(rel(u), init);
const hz = (id: string | number) => `https://ssd.jpl.nasa.gov/api/horizons.api?format=json&COMMAND=%27${id}%27`;
const HZ_OK = JSON.stringify({ result: 'header\n$$SOE\n2461000.5, A.D. 2026-Dec-13 00:00:00.0000, 1, 2, 3, 4, 5, 6,\n$$EOE\n' });
const hzOk = () => new Response(HZ_OK, { status: 200, headers: { 'content-type': 'application/json' } });
const CT = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json';
const LL2 = (n: number) => `https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=${n}&mode=detailed`;
const LL2_OK = JSON.stringify({ count: 1, results: [{ id: 'a' }] });
const json = (body: string, init: ResponseInit = {}) => new Response(body, { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const deferred = () => {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
};

describe('relay cache: lifetime', () => {
  it('answers the second request of the hour from the cache, then asks the upstream again after an hour', async () => {
    const { relay, calls, clock } = setup(hzOk);
    const a = await relay(get(hz(499)));
    expect(a.status).toBe(200);
    expect(await a.text()).toBe(HZ_OK);
    expect(a.headers.get('age')).toBe('0');
    expect(a.headers.get('cache-control')).toBe('public, max-age=3600');
    clock.t += 10 * 60_000;
    const b = await relay(get(hz(499)));
    expect(await b.text()).toBe(HZ_OK);
    expect(b.headers.get('age')).toBe('600');
    expect(b.headers.get('cache-control')).toBe('public, max-age=3000');
    expect(calls).toHaveLength(1);
    clock.t += 51 * 60_000;
    await relay(get(hz(499)));
    expect(calls).toHaveLength(2);
  });

  it('is keyed by the normalised URL (parameter order) and by the body for POST, and HEAD is answered from the GET entry', async () => {
    const { relay, calls } = setup(hzOk);
    await relay(get('https://ssd.jpl.nasa.gov/api/horizons.api?b=2&a=1'));
    await relay(get('https://ssd.jpl.nasa.gov/api/horizons.api?a=1&b=2'));
    expect(calls).toHaveLength(1);
    const head = await relay(get('https://ssd.jpl.nasa.gov/api/horizons.api?a=1&b=2', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('age')).toBe('0');
    expect(calls).toHaveLength(1);

    const mast = JSON.stringify({ status: 'COMPLETE', data: [] });
    const m = setup(() => json(mast));
    const post = (body: string) => new Request(rel('https://mast.stsci.edu/api/v0/invoke'), { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    await m.relay(post('request=1'));
    await m.relay(post('request=2'));
    await m.relay(post('request=1'));
    expect(m.calls.map((c) => c.body)).toEqual(['request=1', 'request=2']);
  });

  it('keeps CelesTrak for 2 h (its own rule), Launch Library 2 for 1 h', async () => {
    const { relay, calls, clock } = setup((url) => (url.includes('celestrak') ? json('[{"OBJECT_NAME":"ISS"}]') : json(LL2_OK)));
    await relay(get(CT));
    await relay(get(LL2(15)));
    clock.t += 90 * 60_000;
    expect((await relay(get(CT))).headers.get('cache-control')).toBe('public, max-age=1800');
    await relay(get(LL2(15)));
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['celestrak.org', 'll.thespacedevs.com', 'll.thespacedevs.com']);
    clock.t += 31 * 60_000;
    await relay(get(CT));
    expect(calls).toHaveLength(4);
  });

  it('allow-lists Launch Library 2 for the launch lists only, GET and HEAD', () => {
    expect(matchAllowed(LL2(15), 'GET')).not.toBeNull();
    expect(matchAllowed('https://ll.thespacedevs.com/2.3.0/launches/previous/?limit=10', 'HEAD')).not.toBeNull();
    expect(matchAllowed(LL2(15), 'POST')).toBeNull();
    expect(matchAllowed('https://ll.thespacedevs.com/2.3.0/astronauts/', 'GET')).toBeNull();
    expect(matchAllowed('https://ll.thespacedevs.com/', 'GET')).toBeNull();
  });

  it('holds the whole cache policy in the allow-list entries', () => {
    const bySource = new Map(ALLOW_LIST.filter((e) => e.cache).map((e) => [e.cache!.source, e.cache!]));
    expect([...bySource.keys()].sort()).toEqual(['celestrak', 'horizons', 'll2', 'mast', 'mmgis']);
    expect(bySource.get('celestrak')!.ttlMs).toBe(2 * HOUR);
    for (const [s, p] of bySource) if (s !== 'celestrak') expect(p.ttlMs).toBe(HOUR);
    expect(bySource.get('ll2')!.budgetPerHour).toBeLessThan(15);
    expect(bySource.get('horizons')!.budgetPerHour).toBeGreaterThanOrEqual(80 * 1.5);
    expect(ALLOW_LIST.filter((e) => e.auth).every((e) => !e.cache)).toBe(true);
  });
});

describe('relay cache: single flight and the total bound', () => {
  it('shares one upstream call between concurrent identical requests; a client that leaves does not abort it for the others', async () => {
    const d = deferred();
    const { relay, calls } = setup(() => d.promise);
    const leaving = new AbortController();
    const p1 = relay(get(hz(1), { signal: leaving.signal }));
    const p2 = relay(get(hz(1)));
    const p3 = relay(get(hz(1)));
    await new Promise((r) => setTimeout(r, 10));
    leaving.abort();
    d.resolve(hzOk());
    const [a, b, c] = await Promise.all([p1, p2, p3]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get('authorization')).toBeNull();
    // the call finished into the cache even though its first asker left
    expect((await relay(get(hz(1)))).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('lets a finished upstream call fill the cache when every client has left', async () => {
    const d = deferred();
    const { relay, calls } = setup(() => d.promise);
    const ctl = new AbortController();
    const p = relay(get(hz(7), { signal: ctl.signal }));
    await new Promise((r) => setTimeout(r, 5));
    ctl.abort();
    d.resolve(hzOk());
    await p;
    await new Promise((r) => setTimeout(r, 5));
    expect((await relay(get(hz(7)))).headers.get('age')).toBe('0');
    expect(calls).toHaveLength(1);
  });

  it('80 targets x many visitors is 80 upstream calls an hour', async () => {
    const { relay, calls, clock } = setup(hzOk);
    const visit = async () => {
      for (let i = 0; i < 80; i++) expect((await relay(get(hz(i)))).status).toBe(200);
    };
    for (let v = 0; v < 25; v++) await visit();
    expect(calls).toHaveLength(80);
    // a visitor who comes at the same moment as many others
    clock.t += HOUR + 1000;
    await Promise.all(Array.from({ length: 10 }, visit));
    expect(calls).toHaveLength(160);
  });

  it('answers 429 with Retry-After and makes no upstream call once the hourly budget of a source is used up', async () => {
    const { relay, calls, clock } = setup(() => json(LL2_OK));
    for (let i = 0; i < 10; i++) expect((await relay(get(LL2(i + 1)))).status).toBe(200);
    expect(calls).toHaveLength(10);
    const over = await relay(get(LL2(99)));
    expect(over.status).toBe(429);
    expect(over.headers.get('cache-control')).toBe('no-store');
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(over.headers.get('retry-after'))).toBeLessThanOrEqual(3600);
    expect(calls).toHaveLength(10);
    // a cached answer is still served, and the budget returns as the hour rolls
    expect((await relay(get(LL2(1)))).status).toBe(200);
    clock.t += HOUR + 1000;
    expect((await relay(get(LL2(99)))).status).toBe(200);
    expect(calls).toHaveLength(11);
  });

  it('serves the stale copy when the budget is used up and the entry has expired', async () => {
    const group = (n: number) => `https://celestrak.org/NORAD/elements/gp.php?GROUP=g${n}&FORMAT=json`;
    const { relay, calls, clock } = setup(() => json('[{"x":1}]'));
    await relay(get(group(0)));
    clock.t += 100 * 60_000;
    for (let i = 1; i <= 29; i++) expect((await relay(get(group(i)))).status).toBe(200);
    expect(calls).toHaveLength(30);
    clock.t += 22 * 60_000; // group 0 is 2 h 2 min old, the budget window still holds the 29 newer calls and one more is the last
    expect((await relay(get(group(30)))).status).toBe(200);
    const stale = await relay(get(group(0)));
    expect(stale.status).toBe(200);
    expect(stale.headers.get('cache-control')).toBe('public, max-age=60');
    expect(Number(stale.headers.get('age'))).toBeGreaterThan(7200);
    expect(calls).toHaveLength(31);
  });

  it('runs at most the source concurrency at once and spaces the call starts', async () => {
    let active = 0, peak = 0;
    const starts: number[] = [];
    const clock = { t: T0 };
    const relay = createRelay({
      now: () => clock.t,
      sleep: async (ms) => void (clock.t += ms),
      fetch: async () => {
        starts.push(clock.t);
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return json(LL2_OK);
      },
    });
    await Promise.all([1, 2, 3, 4].map((i) => relay(get(LL2(i)))));
    expect(peak).toBe(1);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(2000);
  });
});

describe('relay cache: upstream trouble', () => {
  it('serves the stale copy (kept up to 24 h) when the upstream fails, and not after that', async () => {
    let fail = false;
    const { relay, calls, clock } = setup(() => (fail ? new Response('overloaded', { status: 503 }) : hzOk()));
    await relay(get(hz(1)));
    clock.t += 3 * HOUR;
    fail = true;
    const stale = await relay(get(hz(1)));
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe(HZ_OK);
    expect(stale.headers.get('age')).toBe(String(3 * 3600));
    expect(stale.headers.get('cache-control')).toBe('public, max-age=60');
    expect(calls).toHaveLength(2);
    clock.t += 22 * HOUR; // 25 h old
    expect((await relay(get(hz(1)))).status).toBe(503);
  });

  it('backs off after 403/429/503 for the Retry-After or the floor: no upstream calls, 503 with Retry-After when there is nothing stale', async () => {
    const { relay, calls, clock } = setup(() => new Response('slow down', { status: 429, headers: { 'retry-after': '7200' } }));
    const first = await relay(get(CT));
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('7200');
    expect(first.headers.get('cache-control')).toBe('no-store');
    const other = await relay(get('https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=json'));
    expect(other.status).toBe(503);
    expect(Number(other.headers.get('retry-after'))).toBe(7200);
    expect(calls).toHaveLength(1);
    clock.t += 7200_000 + 1;
    await relay(get(CT));
    expect(calls).toHaveLength(2);
  });

  it('uses the source floor when Retry-After is shorter, and does not back off other sources', async () => {
    const { relay, calls } = setup((url) => (url.includes('horizons') ? new Response('x', { status: 503, headers: { 'retry-after': '5' } }) : json(LL2_OK)));
    const r = await relay(get(hz(1)));
    expect(r.headers.get('retry-after')).toBe(String(15 * 60));
    expect((await relay(get(hz(2)))).status).toBe(503);
    expect((await relay(get(LL2(1)))).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('does not keep a 200 answer that carries an error (Horizons overload, CelesTrak plain text)', async () => {
    const bad = JSON.stringify({ result: 'API ERROR: service temporarily unavailable' });
    const hzRelay = setup(() => json(bad));
    const a = await hzRelay.relay(get(hz(1)));
    expect(await a.text()).toBe(bad); // the client still sees what the upstream said
    expect(a.headers.get('cache-control')).toBe('no-store');
    await hzRelay.relay(get(hz(1)));
    expect(hzRelay.calls).toHaveLength(2);
    expect((await hzRelay.relay(get(hz(2)))).status).toBe(200);

    const ct = setup(() => new Response("GP data has not updated since your last successful download of this data at 2026-12-13 08:00:00 UTC. Data is updated once every 2 hours.", { status: 200, headers: { 'content-type': 'text/plain' } }));
    expect((await ct.relay(get(CT))).headers.get('cache-control')).toBe('no-store');
    await ct.relay(get(CT));
    expect(ct.calls).toHaveLength(2);
  });

  it('prefers the stale copy to an error body that came with a 200', async () => {
    let bad = false;
    const { relay, clock } = setup(() => (bad ? json('{"error":"busy"}') : hzOk()));
    await relay(get(hz(1)));
    clock.t += 2 * HOUR;
    bad = true;
    expect(await (await relay(get(hz(1)))).text()).toBe(HZ_OK);
  });

  it('only a complete 200 is kept: other statuses and an oversized answer are not', async () => {
    const notFound = setup(() => new Response('nope', { status: 404 }));
    await notFound.relay(get(hz(1)));
    await notFound.relay(get(hz(1)));
    expect(notFound.calls).toHaveLength(2);
    const big = setup(hzOk, { maxResponseBytes: 20 });
    expect((await big.relay(get(hz(1)))).status).toBe(502);
    expect((await big.relay(get(hz(1)))).status).toBe(502);
    expect(big.calls).toHaveLength(2);
  });
});

describe('relay cache: credentials are never cached or shared', () => {
  it('refuses an Authorization header on a cached source without calling the upstream or touching the cache', async () => {
    const { relay, calls } = setup(() => json(LL2_OK));
    await relay(get(LL2(1)));
    const res = await relay(get(LL2(1), { headers: { authorization: 'Token secret' } }));
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).not.toContain('secret');
    expect(calls).toHaveLength(1);
    // and nothing from the credentialed request filled an entry
    const other = await relay(get(hz(5), { headers: { authorization: 'Bearer x' } }));
    expect(other.status).toBe(400);
    expect(calls).toHaveLength(1);
  });

  it('passes DISCOS through with the credential, every time, with no-store', async () => {
    const { relay, calls } = setup(() => json('{"data":[]}'));
    const req = () => get('https://discosweb.esoc.esa.int/api/objects', { headers: { authorization: 'Bearer tok', 'discosweb-apiversion': '2' } });
    const a = await relay(req());
    const b = await relay(req());
    expect(calls).toHaveLength(2);
    expect(calls[0].headers.get('authorization')).toBe('Bearer tok');
    expect(a.headers.get('cache-control')).toBe('no-store');
    expect(b.headers.get('age')).toBeNull();
    // even a request without a credential is not answered from a shared copy
    await relay(get('https://discosweb.esoc.esa.int/api/objects'));
    expect(calls).toHaveLength(3);
  });

  it('runs Space-Track once per request: login, query, logout, no-store, nothing kept', async () => {
    const { relay, calls } = setup((url) => {
      if (url.includes('/login')) return new Response('{}', { status: 200, headers: { 'set-cookie': 'chocolatechip=1; path=/' } });
      if (url.includes('/logout')) return new Response('', { status: 200 });
      return json('[{"NORAD_CAT_ID":"25544"}]');
    });
    const post = () =>
      new Request('http://app.test/relay/spacetrack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identity: 'a@b.c', password: 'pw', query: '/basicspacedata/query/class/gp/NORAD_CAT_ID/25544/format/json' }),
      });
    const a = await relay(post());
    expect(a.headers.get('cache-control')).toBe('no-store');
    await relay(post());
    expect(calls.filter((c) => c.url.includes('/query/'))).toHaveLength(2);
    expect(calls).toHaveLength(6);
  });
});

describe('relay cache: per-request headers on a cached answer', () => {
  it('adds CORS for the asking origin only, never from the stored copy, and exposes Age', async () => {
    const { relay, calls } = setup(hzOk, { allowedOrigins: ['http://a.test', 'http://b.test'] });
    const a = await relay(get(hz(1), { headers: { origin: 'http://a.test' } }));
    expect(a.headers.get('access-control-allow-origin')).toBe('http://a.test');
    const b = await relay(get(hz(1), { headers: { origin: 'http://b.test' } }));
    expect(b.headers.get('access-control-allow-origin')).toBe('http://b.test');
    expect(b.headers.get('vary')).toBe('Origin');
    expect(b.headers.get('access-control-expose-headers')).toMatch(/\bage\b/);
    expect(b.headers.get('access-control-expose-headers')).toMatch(/cache-control/);
    const evil = await relay(get(hz(1), { headers: { origin: 'http://evil.test' } }));
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    expect(evil.headers.get('vary')).toBe('Origin');
    const plain = await relay(get(hz(1)));
    expect(plain.headers.get('access-control-allow-origin')).toBeNull();
    expect(calls).toHaveLength(1);
    for (const r of [a, b, evil, plain]) {
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    }
  });

  it('keeps a scriptable type inert when it comes from the cache', async () => {
    const html = '<script>1</script>';
    const { relay } = setup(() => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }), {
      cache: createMemoryCache({ now: () => T0 }),
    });
    // an HTML 200 fails the Horizons check, so it is not kept; the type is made inert on the way out
    expect((await relay(get(hz(1)))).headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });
});

describe('relay cache: redirects are re-checked', () => {
  it('follows a redirect inside the same source and caches the final answer', async () => {
    const { relay, calls } = setup((url) =>
      url.endsWith('GROUP=a') ? new Response(null, { status: 302, headers: { location: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=b' } }) : json('[{"x":1}]'),
    );
    expect((await relay(get('https://celestrak.org/NORAD/elements/gp.php?GROUP=a'))).status).toBe(200);
    await relay(get('https://celestrak.org/NORAD/elements/gp.php?GROUP=a'));
    expect(calls).toHaveLength(2);
  });

  it('refuses a redirect to a host that is not allowed, and one to another source', async () => {
    const evil = setup(() => new Response(null, { status: 302, headers: { location: 'https://evil.test/x' } }));
    expect((await evil.relay(get(hz(1)))).status).toBe(403);
    expect(evil.calls).toHaveLength(1);
    const other = setup(() => new Response(null, { status: 302, headers: { location: 'https://discosweb.esoc.esa.int/api/objects' } }));
    const r = await other.relay(get(hz(1)));
    expect(r.status).toBe(403);
    expect(other.calls).toHaveLength(1);
    expect((await other.relay(get(hz(1)))).status).toBe(403); // nothing was kept
    expect(other.calls).toHaveLength(2);
  });
});

describe('memory cache', () => {
  const entry = (n: number, storedAt = T0): CachedAnswer => ({ status: 200, contentType: 'x', body: new Uint8Array(n), storedAt, freshUntil: storedAt + HOUR });

  it('drops the least recently used entries past the byte cap and refuses an entry above the entry cap', async () => {
    const c = createMemoryCache({ maxBytes: 3000, maxEntryBytes: 1500, now: () => T0 });
    await c.put('a', entry(1000), HOUR);
    await c.put('b', entry(1000), HOUR);
    await c.get('a'); // a is now the most recent
    await c.put('c', entry(1000), HOUR);
    expect(await c.get('b')).toBeUndefined();
    expect(await c.get('a')).toBeDefined();
    expect(await c.get('c')).toBeDefined();
    await c.put('big', entry(1600), HOUR);
    expect(await c.get('big')).toBeUndefined();
    expect(c.bytes).toBeLessThanOrEqual(3000);
  });

  it('forgets an entry once it is kept past its time and counts a replaced entry once', async () => {
    let t = T0;
    const c = createMemoryCache({ now: () => t });
    await c.put('k', entry(100), 1000);
    const bytes = c.bytes;
    await c.put('k', entry(100), 1000);
    expect(c.bytes).toBe(bytes);
    expect(c.size).toBe(1);
    t += 1001;
    expect(await c.get('k')).toBeUndefined();
    expect(c.size).toBe(0);
  });

  it('the relay works through an injected cache and survives one that throws', async () => {
    const broken = { get: async () => Promise.reject(new Error('down')), put: async () => Promise.reject(new Error('down')) };
    const { relay, calls } = setup(hzOk, { cache: broken });
    expect((await relay(get(hz(1)))).status).toBe(200);
    expect((await relay(get(hz(1)))).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
});
