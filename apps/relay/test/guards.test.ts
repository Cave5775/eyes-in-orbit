import { describe, expect, it } from 'vitest';
import { createAccounts, createRate } from '../src/guards';
import { createRelay, type FetchLike } from '../src/handler';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** the most calls in any window of `ms` */
const most = (at: number[], ms: number): number => Math.max(0, ...at.map((t) => at.filter((x) => x > t - ms && x <= t).length));

function setup(answer: (url: string) => Response | Promise<Response>) {
  const c = { t: 0 };
  const calls: { url: string; at: number }[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push({ url, at: c.t });
    return answer(url);
  };
  // the wall clock does not matter to the limits: here it runs backwards
  const relay = createRelay({ fetch, store: null, monotonic: () => c.t, now: () => 1e12 - c.t });
  return { c, calls, relay, at: () => calls.map((x) => x.at) };
}
const st = (identity: string, password = 'secret-pw') => new Request('http://app.test/relay/spacetrack', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identity, password, query: '/basicspacedata/query/class/gp/OBJECT_NAME/~~STARLINK/format/json' }),
});
const upstream = (over: { login?: () => Response; query?: () => Response } = {}) => (url: string): Response => {
  if (url.endsWith('/login')) return over.login?.() ?? new Response('""', { headers: { 'set-cookie': 'c=1' } });
  return url.endsWith('/logout') ? new Response('') : (over.query?.() ?? new Response('[]'));
};
const failed = () => new Response('{"Login":"Failed"}');

describe('Space-Track: what leaves the server, whatever visitors send', () => {
  it('one query per account per hour, however the name is written; another account is not affected', async () => {
    const { c, calls, relay } = setup(upstream());
    expect((await relay(st('me@example.test'))).status).toBe(200);
    c.t = 10 * MIN;
    for (const id of ['me@example.test', ' ME@example.test ']) {
      const r = await relay(st(id));
      expect(r.status).toBe(429);
      expect(r.headers.get('retry-after')).toBe('3000');
      expect(await r.text()).not.toMatch(/example|secret/i);
    }
    expect(calls).toHaveLength(3);
    expect((await relay(st('you@example.test'))).status).toBe(200);
    c.t = HOUR;
    expect((await relay(st('me@example.test'))).status).toBe(200);
  });

  it('concurrent requests of one account: only one goes out', async () => {
    const { calls, relay } = setup(upstream());
    const all = await Promise.all(Array.from({ length: 20 }, () => relay(st('a'))));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    expect(all.filter((r) => r.status === 429)).toHaveLength(19);
    expect(calls).toHaveLength(3);
  });

  it('three failed logins an hour per account, a login the upstream does not answer included; a query is not used up by them', async () => {
    let login: () => Response = failed;
    const { c, calls, relay } = setup(upstream({ login: () => login() }));
    expect((await relay(st('a'))).status).toBe(401);
    expect((await relay(st('a', 'other'))).status).toBe(401);
    login = () => new Response('', { status: 503 });
    expect((await relay(st('a'))).status).toBe(502);
    login = () => new Response('""', { headers: { 'set-cookie': 'c=1' } });
    const r = await relay(st('a'));
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('3600');
    expect(calls).toHaveLength(3);
    c.t = HOUR;
    expect((await relay(st('a'))).status).toBe(200);
  });

  it('a flood of accounts stays under 20 a minute and 200 an hour, login, query and logout together, and every session is closed', async () => {
    const { c, calls, relay, at } = setup(upstream());
    let refused = 0;
    for (let i = 0; i < 600; i++) {
      c.t = i * 12_000;
      const rs = await Promise.all([0, 1, 2].map((k) => relay(st(`u${i}-${k}`))));
      refused += rs.filter((r) => r.status === 429 && Number(r.headers.get('retry-after')) > 0).length;
    }
    expect(most(at(), MIN)).toBeLessThanOrEqual(20);
    expect(most(at(), HOUR)).toBeLessThanOrEqual(200);
    expect(calls.length).toBeGreaterThan(300);
    expect(refused).toBeGreaterThan(1000);
    expect(calls.filter((x) => x.url.endsWith('/logout'))).toHaveLength(calls.filter((x) => x.url.endsWith('/login')).length);
  });

  it('a login with a wrong password frees the places of the query and the logout', async () => {
    const { calls, relay } = setup(upstream({ login: failed }));
    for (let i = 0; i < 30; i++) await relay(st(`u${i}`));
    // 18 logins, then the three places of one more request do not fit under 20
    expect(calls).toHaveLength(18);
  });

  it('a 429 of Space-Track is heeded for everybody', async () => {
    const { c, calls, relay } = setup(upstream({ query: () => new Response('slow down', { status: 429, headers: { 'retry-after': '7200' } }) }));
    expect((await relay(st('a'))).status).toBe(429);
    c.t = 1.9 * HOUR;
    expect((await relay(st('b'))).status).toBe(429);
    expect(calls).toHaveLength(3);
    c.t = 2 * HOUR;
    await relay(st('b'));
    expect(calls).toHaveLength(6);
  });
});

describe('ESA DISCOS: the relay as a whole', () => {
  const get = (token?: string) => new Request(`http://app.test/relay?url=${encodeURIComponent('https://discosweb.esoc.esa.int/api/objects?filter=x')}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('at most 10 a minute and 200 an hour, with any number of tokens; over it 429 with Retry-After', async () => {
    const { c, calls, relay, at } = setup(() => new Response('{}'));
    let last: Response | undefined;
    for (let i = 0; i < 1500; i++) {
      c.t = i * 5000;
      last = await relay(get(`t${i}`));
      if (last.status === 429) expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(most(at(), MIN)).toBeLessThanOrEqual(10);
    expect(most(at(), HOUR)).toBeLessThanOrEqual(200);
    expect(calls.length).toBeGreaterThan(390);
  });

  it('honours 429 with Retry-After, and waits 5 min without one', async () => {
    let ra: string | undefined = '600';
    const { c, calls, relay } = setup(() => new Response('', { status: 429, headers: ra ? { 'retry-after': ra } : {} }));
    await relay(get('a'));
    const r = await relay(get('b'));
    expect([r.status, r.headers.get('retry-after')]).toEqual([429, '600']);
    expect(calls).toHaveLength(1);
    c.t = 600_000;
    ra = undefined;
    await relay(get('a'));
    expect(calls).toHaveLength(2);
    expect((await relay(get('b'))).headers.get('retry-after')).toBe('300');
  });

  it('without a token nothing is sent; redirects count', async () => {
    const { calls, relay } = setup(() => new Response(null, { status: 302, headers: { location: '/api/objects?y=1' } }));
    expect((await relay(get())).status).toBe(401);
    expect(calls).toHaveLength(0);
    await relay(get('a'));
    await relay(get('a'));
    await relay(get('a'));
    expect(calls).toHaveLength(10);
  });
});

describe('guards', () => {
  it('a reservation is all or nothing and released places can be used', () => {
    const c = { t: 0 };
    const r = createRate(5, 100, () => c.t);
    expect(r.reserve(3)).toBeNull();
    expect(r.reserve(3)?.retryAfterMs).toBeGreaterThan(0);
    r.release(3);
    expect(r.reserve(5)).toBeNull();
    for (let i = 0; i < 5; i++) r.send();
    c.t = 20_000;
    expect(r.reserve(1)).toEqual({ retryAfterMs: 40_000 });
    c.t = 60_000;
    expect(r.reserve(1)).toBeNull();
  });

  it('the key of an account says nothing about it and differs between processes', async () => {
    const [a, b] = [createAccounts(() => 0), createAccounts(() => 0)];
    const key = await a.keyOf('me@example.test');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await a.keyOf(' Me@Example.test')).toBe(key);
    expect(await b.keyOf('me@example.test')).not.toBe(key);
  });
});
