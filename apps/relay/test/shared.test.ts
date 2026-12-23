import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/handler';
import { DAY_MS, PLANS, type SourceId } from '../src/schedule';
import { HORIZONS_TARGETS } from '../src/shapes-data';
import { celestrakKey, celestrakUpstream, horizonsKey, horizonsUpstream, mastUpstream, mmgisUpstream, MMGIS_FILES } from '../src/shapes';
import type { RelayStore } from '../src/store';
import { openSqliteStore } from '../src/store-sqlite';
import { DAY, HOUR, MIN, SOURCES, T0, World, good, sourceOf } from './sim';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach((f) => f()));

function fileStore(): { store: RelayStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'eio-shared-'));
  const path = join(dir, 'relay.sqlite');
  const store = openSqliteStore(path, { durable: false });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return { store, path };
}
/** every row of every table, and the bytes of the database and its log */
function fingerprint(path: string): string {
  const db = new DatabaseSync(path);
  const h = createHash('sha256');
  for (const t of ['lease', 'clock', 'jobs', 'sources', 'attempts', 'answers']) h.update(JSON.stringify(db.prepare(`SELECT rowid, * FROM ${t} ORDER BY rowid`).all(), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v)));
  const files = [path, `${path}-wal`].map((f) => readFileSync(f));
  db.close();
  for (const f of files) h.update(f);
  return h.digest('hex');
}
const ask = (u: string, init?: RequestInit) => new Request(`http://app.test/relay?url=${encodeURIComponent(u)}`, init);
const row = (cmd: string) => HORIZONS_TARGETS.find((r) => r[0] === cmd)!;
const noFetch = async (): Promise<Response> => {
  throw new Error('the handler must not ask a shared source');
};
/** puts an answer and its schedule in the store as the collector does */
function put(store: RelayStore, source: SourceId, key: string, body: string, storedAt: number, nextAt: number): void {
  store.transact((tx) => {
    tx.putAnswer(key, { contentType: 'application/json', body: new TextEncoder().encode(body), storedAt });
    tx.putJob(source, key, { attemptAt: storedAt, successAt: storedAt, nextAt, failures: 0, error: null });
  });
}

describe('visitors cannot cause, hasten or delay a request to a shared source', () => {
  /** what visitors may send: everything the app asks, and what it never would */
  function requests(now: number): Request[] {
    const out: Request[] = [];
    const real = [
      ...PLANS.celestrak.jobs, ...PLANS.horizons.jobs, ...PLANS.mmgis.jobs, ...PLANS.mast.jobs,
    ].flatMap((j) => [j.url(now), j.url(now - DAY), j.url(now + DAY)]);
    for (const u of real) {
      out.push(ask(u), ask(u, { method: 'HEAD' }), ask(u, { headers: { 'cache-control': 'no-cache', pragma: 'no-cache', 'if-modified-since': 'Wed, 01 Jan 2025 00:00:00 GMT' } }));
      out.push(ask(`${u}&_=${out.length}`), ask(u.replace(/=/, '=x')), ask(u, { method: 'POST', body: 'x' }), ask(u, { headers: { authorization: 'Bearer x' } }));
      out.push(new Request(`http://app.test/relay?url=${encodeURIComponent(u)}&nocache=${out.length}`));
    }
    out.push(ask('https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=json'), ask(horizonsUpstream(row('-61'), now + 9 * DAY)), ask('https://celestrak.org/'), ask('nonsense'), new Request('http://app.test/relay'));
    return out;
  }
  const statuses = async (relay: (r: Request) => Promise<Response>, now: number): Promise<Record<number, number>> => {
    const n: Record<number, number> = {};
    for (const res of await Promise.all(requests(now).map(relay))) n[res.status] = (n[res.status] ?? 0) + 1;
    return n;
  };

  it('thousands of requests, with nothing collected, everything collected, stale, during a hold and after a restart: 0 calls, the ledger unchanged', async () => {
    const { store, path } = fileStore();
    let bad = false;
    const w = new World((u) => (bad ? new Response('no', { status: 403 }) : good(u)));
    const relay = createRelay({ fetch: noFetch, store, now: w.now });
    let total = 0;
    const flood = async (): Promise<Record<number, number>> => {
      const before = { ledger: fingerprint(path), sent: w.sent.length };
      const n = await statuses(relay, w.now());
      total += Object.values(n).reduce((a, b) => a + b, 0);
      expect(w.sent).toHaveLength(before.sent);
      expect(fingerprint(path)).toBe(before.ledger);
      return n;
    };
    const empty = await flood();
    expect(empty[200]).toBeUndefined();
    expect(empty[409]).toBeGreaterThan(1000);
    const c = w.collector(store, 'a');
    c.start();
    await w.advance(20 * MIN);
    const full = await flood();
    expect(full[409]).toBeUndefined();
    expect(full[200]).toBe(empty[409]);
    bad = true;
    await w.advance(2 * DAY);
    expect(w.log.length).toBeGreaterThan(3); // every source is held
    expect((await flood())[200]).toBe(full[200]);
    c.stop();
    await w.advance(DAY); // nobody collects: everything is overdue
    await flood();
    expect(total).toBeGreaterThan(8000);
  }, 60_000);

  it('a collector sends the very same requests at the very same times with and without visitors', async () => {
    const run = async (visitors: boolean): Promise<string[]> => {
      const store = openSqliteStore(':memory:');
      cleanup.push(() => store.close());
      const w = new World((u) => (sourceOf(u) === 'horizons' && u.includes('%27-61%27') ? new Response('', { status: 503 }) : good(u)));
      const relay = createRelay({ fetch: noFetch, store, now: w.now });
      w.collector(store, 'a').start();
      for (let i = 0; i < 12; i++) {
        await w.advance(HOUR / 3);
        if (visitors) await Promise.all(SOURCES.flatMap((id) => PLANS[id].jobs.slice(0, 20).map((j) => relay(ask(j.url(w.now()))))));
      }
      return w.sent.map((s) => `${s.start} ${s.url}`);
    };
    expect(await run(true)).toEqual(await run(false));
  });
});

describe('answers of the shared sources', () => {
  const setup = () => {
    const { store } = fileStore();
    const c = { t: T0 };
    return { store, c, relay: createRelay({ fetch: noFetch, store, now: () => c.t, allowedOrigins: ['http://a.test'] }) };
  };

  it('an answer carries its age, and what max-age leaves of it is the time until the next refresh, between 60 s and 1 h; HEAD is the same without a body', async () => {
    const { store, c, relay } = setup();
    put(store, 'celestrak', celestrakKey('active'), '[{"a":1}]', T0, T0 + 3 * HOUR);
    const at = async (t: number) => {
      c.t = t;
      const r = await relay(ask(celestrakUpstream('active')));
      return [r.status, r.headers.get('age'), r.headers.get('cache-control')];
    };
    expect(await at(T0 + 10 * MIN)).toEqual([200, '600', 'public, max-age=4200']);
    expect(await at(T0 + 2.5 * HOUR)).toEqual([200, '9000', 'public, max-age=10800']);
    expect(await at(T0 + 90 * DAY)).toEqual([200, String(90 * 86_400), `public, max-age=${90 * 86_400 + 60}`]); // GP data is served at any age
    expect(await at(T0 - HOUR)).toEqual([200, '0', 'public, max-age=3600']); // the clock went back
    const head = await relay(ask(celestrakUpstream('active'), { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('content-type')).toBe('application/json');
  });

  it("today's request gets the newest table, also one collected days ago; a table whose window has passed is no answer", async () => {
    const { store, c, relay } = setup();
    for (const cmd of ['599', '-85']) put(store, 'horizons', horizonsKey(row(cmd)), `{"result":"${cmd}"}`, T0, T0 + DAY);
    c.t = T0 + 2.9 * DAY;
    for (const cmd of ['599', '-85']) expect(await (await relay(ask(horizonsUpstream(row(cmd), c.t)))).json()).toEqual({ result: cmd });
    c.t = T0 + 3.1 * DAY; // the lunar orbiter's table ends 3 days after its day
    expect((await relay(ask(horizonsUpstream(row('-85'), c.t)))).status).toBe(409);
    expect((await relay(ask(horizonsUpstream(row('599'), c.t)))).status).toBe(200);
  });

  it('every table still covers now with a margin of a day and a half when the next one is due', () => {
    HORIZONS_TARGETS.forEach((r, i) => {
      for (let d = 0; d < 7; d++) {
        const wait = PLANS.horizons.jobs[i].nextAt(T0 + d * DAY_MS) - (T0 + d * DAY_MS);
        expect(r[4] - wait, r.join(' ')).toBeGreaterThan(1.5 * DAY_MS);
      }
    });
  });

  it('no copy yet: 409 with a Retry-After from the schedule, readable from another origin, never kept', async () => {
    const { store, c, relay } = setup();
    const wait = async (u: string) => Number((await relay(ask(u))).headers.get('retry-after'));
    // nobody collects: long enough that four CelesTrak groups stay under the browser's 15 requests an hour
    expect(await wait(celestrakUpstream('active'))).toBe(1200);
    put(store, 'celestrak', celestrakKey('x'), '', 1, 1);
    store.transact((tx) => tx.setLease({ owner: 'a', expiresAt: T0 + 5 * MIN }));
    // the first fill is under way: about the time it takes
    expect(await wait(celestrakUpstream('active'))).toBe(60);
    expect(await wait(horizonsUpstream(row('-61'), T0))).toBe(400);
    expect(await wait(mastUpstream('HST', 'JUPITER', T0))).toBe(200);
    expect(await wait(mmgisUpstream(MMGIS_FILES[0]))).toBe(60);
    store.transact((tx) => tx.putSource('celestrak', { heldUntil: T0 + 30 * MIN, busyUntil: 0, claim: '', failures: 1, refusals: 0, error: 'x' }));
    expect(await wait(celestrakUpstream('active'))).toBe(1800);
    c.t = T0 - 10 * HOUR;
    expect(await wait(celestrakUpstream('active'))).toBe(3600);
    const r = await relay(ask(celestrakUpstream('active'), { headers: { origin: 'http://a.test' } }));
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'not collected yet' });
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('access-control-expose-headers')).toContain('retry-after');
  });

  it('a table that was collected while the clock was ahead is no answer; GP data is', async () => {
    const { store, relay } = setup();
    put(store, 'horizons', horizonsKey(row('599')), '{}', T0 + 30 * DAY, T0 + DAY);
    put(store, 'celestrak', celestrakKey('active'), '[]', T0 + 30 * DAY, T0 + DAY);
    expect((await relay(ask(horizonsUpstream(row('599'), T0)))).status).toBe(409);
    const gp = await relay(ask(celestrakUpstream('active')));
    expect([gp.status, gp.headers.get('age')]).toEqual([200, '0']);
  });

  it('the body is read from the store once per stored answer, never for HEAD, and a newer one of another process is noticed', async () => {
    const { store } = setup();
    const body = `[${'1,'.repeat(200_000)}1]`;
    put(store, 'celestrak', celestrakKey('active'), body, T0, T0 + DAY);
    let loads = 0;
    const relay = createRelay({ fetch: noFetch, now: () => T0 + MIN, store: { read: store.read, load: (k) => (loads++, store.load(k)) } });
    const url = celestrakUpstream('active');
    for (let i = 0; i < 50; i++) expect((await relay(ask(url, { method: 'HEAD' }))).status).toBe(200);
    expect(loads).toBe(0);
    const all = await Promise.all(Array.from({ length: 50 }, () => relay(ask(url))));
    expect(loads).toBe(1);
    expect(await all[0].text()).toBe(body);
    // a slow client gets views of the one copy in small pieces, not a copy of its own
    const piece = async (r: Response) => (await r.body!.getReader().read()).value!;
    const [a, b] = [await piece(all[1]), await piece(all[2])];
    expect(a.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(a.buffer).toBe(b.buffer);
    put(store, 'celestrak', celestrakKey('active'), '[2]', T0 + 1000, T0 + DAY);
    expect(await (await relay(ask(url))).text()).toBe('[2]');
    expect(loads).toBe(2);
  });

  it('CORS headers belong to the request, not to the stored answer; a scriptable type is made inert', async () => {
    const { store, relay } = setup();
    store.transact((tx) => tx.putAnswer(celestrakKey('active'), { contentType: 'text/html', body: new TextEncoder().encode('<script>'), storedAt: T0 }));
    const mine = await relay(ask(celestrakUpstream('active'), { headers: { origin: 'http://a.test' } }));
    expect(mine.headers.get('access-control-allow-origin')).toBe('http://a.test');
    expect(mine.headers.get('access-control-expose-headers')).toContain('age');
    expect(mine.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const other = await relay(ask(celestrakUpstream('active'), { headers: { origin: 'http://b.test' } }));
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('a credential for a shared source is refused; a store that is missing or broken reads as "no copy yet"', async () => {
    const { relay } = setup();
    expect((await relay(ask(celestrakUpstream('active'), { headers: { authorization: 'Bearer x' } }))).status).toBe(400);
    const fails = () => { throw new Error('disk'); };
    const broken = { read: fails, load: fails };
    for (const store of [null, broken]) {
      const r = await createRelay({ fetch: noFetch, store })(ask(celestrakUpstream('active')));
      expect(r.status).toBe(409);
      expect(await r.text()).not.toContain('disk');
    }
  });
});
