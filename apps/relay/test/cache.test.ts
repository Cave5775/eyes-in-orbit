import { describe, expect, it } from 'vitest';
import { createMemoryCache, type CachedAnswer } from '../src/cache';
import { ALLOW_LIST, createRelay, matchAllowed, type FetchLike, type RelayOptions } from '../src/handler';
import { HORIZONS_TARGETS } from '../src/shapes-data';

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
const DAY = 86_400_000;
const hzTime = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
/** the request the engine sends for target `i` on the UTC day `shift` days from the day of T0 (every one is a request the relay accepts) */
const hz = (i: number, shift = 0): string => {
  const [command, center, step, past, future] = HORIZONS_TARGETS[i];
  const day = Math.floor(T0 / DAY) * DAY + shift * DAY;
  const q = new URLSearchParams({
    format: 'json', COMMAND: `'${command}'`, OBJ_DATA: 'NO', MAKE_EPHEM: 'YES', EPHEM_TYPE: 'VECTORS', CENTER: `'${center}'`, REF_PLANE: 'FRAME',
    START_TIME: `'${hzTime(day - past)}'`, STOP_TIME: `'${hzTime(day + DAY + future)}'`, STEP_SIZE: `'${step} m'`, VEC_TABLE: '2', CSV_FORMAT: 'YES', OUT_UNITS: 'KM-S',
  });
  return `https://ssd.jpl.nasa.gov/api/horizons.api?${q}`;
};
const mast = (target: string) =>
  `https://mast.stsci.edu/api/v0/invoke?request=${encodeURIComponent(JSON.stringify({
    service: 'Mast.Caom.Filtered', format: 'json',
    params: {
      columns: 'obs_collection,instrument_name,filters,target_name,t_min,t_exptime,obs_id,obsid,jpegURL,proposal_id,calib_level',
      filters: [{ paramName: 'obs_collection', values: ['HST'] }, { paramName: 'dataproduct_type', values: ['image'] }, { paramName: 'target_name', values: [target] }, { paramName: 't_min', values: [{ min: Math.floor(T0 / DAY - 4 * 365.25 + 40587), max: 99999 }] }],
    },
    pagesize: 1000, page: 1,
  }))}`;
const HZ_OK = JSON.stringify({ result: 'header\n$$SOE\n2461000.5, A.D. 2026-Dec-13 00:00:00.0000, 1, 2, 3, 4, 5, 6,\n$$EOE\n' });
const hzOk = () => new Response(HZ_OK, { status: 200, headers: { 'content-type': 'application/json' } });
const group = (g: string) => `https://celestrak.org/NORAD/elements/gp.php?GROUP=${g}&FORMAT=json`;
const CT = group('active');
const WAYPOINTS = 'https://mars.nasa.gov/mmgis-maps/M20/Layers/json/M20_waypoints.json';
const WAYPOINTS_OK = '{"type":"FeatureCollection","features":[]}';
const json = (body: string, init: ResponseInit = {}) => new Response(body, { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const deferred = () => {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
};

describe('relay cache: lifetime', () => {
  it('answers the second request of the hour from the cache, then asks the upstream again after an hour', async () => {
    const { relay, calls, clock } = setup(hzOk);
    const a = await relay(get(hz(0)));
    expect(a.status).toBe(200);
    expect(await a.text()).toBe(HZ_OK);
    expect(a.headers.get('age')).toBe('0');
    expect(a.headers.get('cache-control')).toBe('public, max-age=3600');
    clock.t += 10 * 60_000;
    const b = await relay(get(hz(0)));
    expect(await b.text()).toBe(HZ_OK);
    expect(b.headers.get('age')).toBe('600');
    expect(b.headers.get('cache-control')).toBe('public, max-age=3000');
    expect(calls).toHaveLength(1);
    clock.t += 51 * 60_000;
    await relay(get(hz(0)));
    expect(calls).toHaveLength(2);
  });

  it('is keyed by the canonical validated request (parameter order is irrelevant), and HEAD is answered from the GET entry', async () => {
    const { relay, calls } = setup(hzOk);
    const u = new URL(hz(0));
    const reordered = `${u.origin}${u.pathname}?${[...u.searchParams].reverse().map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
    await relay(get(hz(0)));
    await relay(get(reordered));
    expect(calls).toHaveLength(1);
    const head = await relay(get(hz(0), { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('age')).toBe('0');
    expect(calls).toHaveLength(1);
    // different requests are different entries
    const m = setup(() => json(JSON.stringify({ status: 'COMPLETE', data: [] })));
    await m.relay(get(mast('JUPITER')));
    await m.relay(get(mast('MARS')));
    await m.relay(get(mast('JUPITER')));
    expect(m.calls).toHaveLength(2);
  });

  it('keeps CelesTrak for 2 h (its own rule), the others for 1 h', async () => {
    const { relay, calls, clock } = setup((url) => (url.includes('celestrak') ? json('[{"OBJECT_NAME":"ISS"}]') : json(WAYPOINTS_OK)));
    await relay(get(CT));
    await relay(get(WAYPOINTS));
    clock.t += 90 * 60_000;
    expect((await relay(get(CT))).headers.get('cache-control')).toBe('public, max-age=1800');
    await relay(get(WAYPOINTS));
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['celestrak.org', 'mars.nasa.gov', 'mars.nasa.gov']);
    clock.t += 31 * 60_000;
    await relay(get(CT));
    expect(calls).toHaveLength(4);
  });

  it('has no POST for the cached sources, and no Launch Library 2 (the browser calls it directly)', () => {
    expect(matchAllowed(hz(0), 'POST')).toBeNull(); // the app only reads Horizons and MAST: no POST for the cached sources
    expect(matchAllowed(mast('MARS'), 'POST')).toBeNull();
    expect(matchAllowed('https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=15&mode=detailed&ordering=net', 'GET')).toBeNull();
  });

  it('holds the whole cache policy in the allow-list entries', () => {
    const bySource = new Map(ALLOW_LIST.filter((e) => e.cache).map((e) => [e.cache!.source, e.cache!]));
    expect([...bySource.keys()].sort()).toEqual(['celestrak', 'horizons', 'mast', 'mmgis']);
    expect(bySource.get('celestrak')!.ttlMs).toBe(2 * HOUR);
    for (const [s, p] of bySource) if (s !== 'celestrak') expect(p.ttlMs).toBe(HOUR);
    const hzp = bySource.get('horizons')!;
    expect(hzp.budgetPerHour - Math.ceil(hzp.budgetPerHour / 4)).toBeGreaterThanOrEqual(80); // a full set of new targets fits beside the reserve
    expect([...bySource.values()].every((p) => typeof p.shape === 'function' && p.maxBytes > 0)).toBe(true);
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

  it('answers 429 with Retry-After and makes no upstream call once the hourly budget for NEW requests is used up; a cached answer is still served', async () => {
    const { relay, calls, clock } = setup(hzOk);
    // 79 targets on 3 days: 237 distinct valid requests; the budget of 160 keeps 40 for URLs already known, so 120 new ones fit
    const keys: string[] = [];
    for (let shift = -1; shift <= 1; shift++) for (let i = 0; i < HORIZONS_TARGETS.length; i++) keys.push(hz(i, shift));
    let n = 0;
    while ((await relay(get(keys[n]))).status === 200) n++;
    expect(n).toBe(120);
    expect(calls).toHaveLength(120);
    const over = await relay(get(keys[n]));
    expect(over.status).toBe(429);
    expect(over.headers.get('cache-control')).toBe('no-store');
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(over.headers.get('retry-after'))).toBeLessThanOrEqual(3600);
    expect(calls).toHaveLength(120);
    expect((await relay(get(keys[0]))).status).toBe(200); // fresh answers are still served
    clock.t += HOUR + 1000;
    expect((await relay(get(keys[n]))).status).toBe(200);
  });

  it('keeps part of the budget for refreshing URLs already in the cache: new URLs cannot starve them', async () => {
    const cache = createMemoryCache({ now: () => T0 });
    const keys: string[] = [];
    for (let shift = -1; shift <= 1; shift++) for (let i = 0; i < HORIZONS_TARGETS.length; i++) keys.push(hz(i, shift));
    // earlier, one request was answered and kept
    const first = setup(hzOk, { cache });
    await first.relay(get(keys[0]));
    // two hours later (the entry is stale; a new relay instance has an empty budget): new URLs use up their share of the budget...
    const second = setup(hzOk, { cache });
    second.clock.t = T0 + 2 * HOUR;
    let n = 1;
    while ((await second.relay(get(keys[n]))).status === 200) n++;
    expect(n - 1).toBe(120);
    expect((await second.relay(get(keys[n]))).status).toBe(429);
    // ...but the known one still gets its refresh
    const refreshed = await second.relay(get(keys[0]));
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get('age')).toBe('0');
    expect(second.calls).toHaveLength(121);
  });

  it('serves the stale copy when the budget is used up and the entry has expired', async () => {
    const cache = createMemoryCache({ now: () => T0 });
    const first = setup(hzOk, { cache });
    await first.relay(get(hz(0)));
    // two hours later the upstream refuses (the source backs off): the expired entry stands in
    const r = setup(() => new Response('no', { status: 429 }), { cache });
    r.clock.t = T0 + 2 * HOUR;
    await r.relay(get(hz(1)));
    const stale = await r.relay(get(hz(0)));
    expect(r.calls).toHaveLength(1);
    expect(stale.status).toBe(200);
    expect(stale.headers.get('cache-control')).toBe('public, max-age=60');
    expect(Number(stale.headers.get('age'))).toBeGreaterThan(3600);
  });

  it('refuses requests the app never makes before the cache, the budget or the upstream (they cost nothing)', async () => {
    const { relay, calls } = setup(hzOk);
    for (let i = 0; i < 300; i++) {
      const junk = [
        `https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=${i + 1}&mode=detailed`, group(`junk${i}`), `${hz(0)}&x=${i}`, mast(`bad;name${i}`),
        `https://mars.nasa.gov/mmgis-maps/M20/Layers/json/${i}.json`,
      ];
      for (const u of junk) expect((await relay(get(u))).status).toBe(403);
    }
    expect(calls).toHaveLength(0);
    for (let i = 0; i < HORIZONS_TARGETS.length; i++) expect((await relay(get(hz(i)))).status).toBe(200); // the whole real set still fits
    expect(calls).toHaveLength(HORIZONS_TARGETS.length);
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
        return json('[{"x":1}]');
      },
    });
    await Promise.all(['stations', 'starlink', 'active', 'beidou'].map((g) => relay(get(group(g)))));
    expect(peak).toBe(1);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(2000);
  });

  it('does not let a caller wait longer than the deadline: 503 with Retry-After while the call goes on and fills the cache', async () => {
    const d = deferred();
    const { relay, calls } = setup(() => d.promise, { queueDeadlineMs: 30 });
    const slow = await relay(get(hz(0)));
    expect(slow.status).toBe(503);
    expect(Number(slow.headers.get('retry-after'))).toBeGreaterThan(0);
    d.resolve(hzOk());
    await new Promise((r) => setTimeout(r, 20));
    const next = await relay(get(hz(0)));
    expect(next.status).toBe(200);
    expect(next.headers.get('cache-control')).toMatch(/^public, max-age=/);
    expect(calls).toHaveLength(1);
  });

  it('a clock that jumps back does not freeze the budget or keep a "future" entry fresh', async () => {
    const { relay, calls, clock } = setup(hzOk);
    await relay(get(hz(0)));
    clock.t -= 3 * DAY; // the host clock was corrected backwards
    const day = (await relay(get(hz(0, -3)))); // a request that is valid at the new time
    expect(day.status).toBe(200);
    const again = await relay(get(hz(0, -3)));
    expect(again.status).toBe(200);
    expect(calls).toHaveLength(2);
    // the first entry says "fresh until T0 + 1 h" which is 3 days away now: not trusted as fresh, but the budget is not held up by its stamp
    for (let i = 1; i <= 100; i++) expect((await relay(get(hz(i % 79, -3)))).status).toBe(200);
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
    const other = await relay(get(group('iridium-33-debris')));
    expect(other.status).toBe(503);
    expect(Number(other.headers.get('retry-after'))).toBe(7200);
    expect(calls).toHaveLength(1);
    clock.t += 7200_000 + 1;
    await relay(get(CT));
    expect(calls).toHaveLength(2);
  });

  it('a CelesTrak repeat-download 403 holds back only that group (409), a real 403 the whole source', async () => {
    const repeat = (g: string) => new Response(`GP data has not updated since your last successful download of GROUP=${g}.`, { status: 403 });
    let refuse = true;
    const { relay, calls, clock } = setup((url) => (refuse && url.includes('GROUP=active') ? repeat('active') : json('[{"OBJECT_NAME":"X"}]')));
    const first = await relay(get(CT));
    expect(first.status).toBe(409);
    expect(first.headers.get('retry-after')).toBe('3600');
    expect((await relay(get(group('iridium-33-debris')))).status).toBe(200);
    expect((await relay(get(CT))).status).toBe(409); // held: no second upstream call
    expect(calls).toHaveLength(2);
    refuse = false;
    clock.t += HOUR + 1;
    expect((await relay(get(CT))).status).toBe(200);
    refuse = true;
    clock.t += 2 * HOUR + 1;
    expect((await relay(get(CT))).status).toBe(200); // the stale copy
    const blocked = setup(() => new Response('Your IP is blocked', { status: 403 }));
    expect((await blocked.relay(get(CT))).status).toBe(403);
    expect((await blocked.relay(get(group('iridium-33-debris')))).status).toBe(503);
  });

  it('uses the source floor when Retry-After is shorter, and does not back off other sources', async () => {
    const { relay, calls } = setup((url) => (url.includes('horizons') ? new Response('x', { status: 503, headers: { 'retry-after': '5' } }) : json(WAYPOINTS_OK)));
    const r = await relay(get(hz(1)));
    expect(r.headers.get('retry-after')).toBe(String(15 * 60));
    expect((await relay(get(hz(2)))).status).toBe(503);
    expect((await relay(get(WAYPOINTS))).status).toBe(200);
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
    expect(big.calls).toHaveLength(1); // not asked again for an hour: it cannot be kept
  });
});

describe('relay cache: what the upstream sees and says', () => {
  it('clamps an upstream Retry-After to 6 h and ignores nonsense', async () => {
    const t = (ra: string | null) => setup(() => new Response('x', { status: 429, headers: ra === null ? {} : { 'retry-after': ra } }));
    const huge = t('999999999');
    expect((await huge.relay(get(CT))).headers.get('retry-after')).toBe(String(6 * 3600));
    expect((await huge.relay(get(group('iridium-33-debris')))).headers.get('retry-after')).toBe(String(6 * 3600));
    const date = t(new Date(T0 + 30 * 24 * HOUR).toUTCString());
    expect((await date.relay(get(CT))).headers.get('retry-after')).toBe(String(6 * 3600));
    for (const bad of ['soon', '-5', '0', 'NaN', '1e99', '']) {
      const r = t(bad);
      expect((await r.relay(get(CT))).headers.get('retry-after'), bad).toBe(String(3600)); // the source's own floor
    }
    const short = t(new Date(T0 + 10 * 60_000).toUTCString());
    expect((await short.relay(get(CT))).headers.get('retry-after')).toBe(String(3600)); // a date shorter than the floor: the floor
  });

  it('sends a fixed accept and no client content-type or other header, so the answer depends on the key alone', async () => {
    const { relay, calls } = setup(hzOk);
    await relay(get(hz(0), { headers: { accept: 'text/plain', 'content-type': 'application/x-evil', cookie: 'a=b', 'x-custom': '1', origin: 'http://x.test' } }));
    await relay(get(hz(1), { headers: { accept: 'text/html' } }));
    for (const c of calls) {
      expect(c.headers.get('accept')).toBe('application/json, text/plain;q=0.9, */*;q=0.1');
      expect(c.headers.get('content-type')).toBeNull();
      expect(c.headers.get('cookie')).toBeNull();
      expect(c.headers.get('x-custom')).toBeNull();
    }
  });

  it('an answer over the per-entry cap of the cache is not reported as kept (no Age, no max-age) and is not asked for again', async () => {
    const small = createMemoryCache({ maxBytes: 1_000_000, maxEntryBytes: 50, now: () => T0 });
    const { relay, calls } = setup(hzOk, { cache: small });
    const a = await relay(get(hz(0)));
    expect(a.status).toBe(200);
    expect(await a.text()).toBe(HZ_OK);
    expect(a.headers.get('age')).toBeNull();
    expect(a.headers.get('cache-control')).toBe('no-store');
    const b = await relay(get(hz(0)));
    expect(b.status).toBe(502);
    expect(calls).toHaveLength(1);
  });
});

describe('relay cache: credentials are never cached or shared', () => {
  it('refuses an Authorization header on a cached source without calling the upstream or touching the cache', async () => {
    const { relay, calls } = setup(() => json(WAYPOINTS_OK));
    await relay(get(WAYPOINTS));
    const res = await relay(get(WAYPOINTS, { headers: { authorization: 'Token secret' } }));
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
      url.includes('GROUP=active') ? new Response(null, { status: 302, headers: { location: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=iridium-33-debris&FORMAT=json' } }) : json('[{"x":1}]'),
    );
    expect((await relay(get(group('active')))).status).toBe(200);
    await relay(get(group('active')));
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
