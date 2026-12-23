import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REQUEST_TIMEOUT_MS, nextRuns } from '../src/collector';
import { PLANS, type SourceId } from '../src/schedule';
import { celestrakKey } from '../src/shapes';
import { HORIZONS_TARGETS } from '../src/shapes-data';
import type { RelayStore } from '../src/store';
import { openSqliteStore } from '../src/store-sqlite';
import { DAY, HOUR, MIN, SOURCES, T0, World, busiestDay, good, jobGaps, perDay, shortestGap, sourceOf, type Answer } from './sim';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach((f) => f()));

function memory(): RelayStore {
  const s = openSqliteStore(':memory:');
  cleanup.push(() => s.close());
  return s;
}
function file(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eio-collect-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}
const only = (source: SourceId, a: (url: string) => Answer) => (url: string): Answer => (sourceOf(url) === source ? a(url) : good(url));

/** what must hold in every run, whatever happened in it */
function expectWithinLimits(w: World): void {
  for (const id of SOURCES) {
    const sent = w.of(id);
    expect(busiestDay(sent), `${id}: busiest 24 h`).toBeLessThanOrEqual(PLANS[id].capPerDay);
    expect(shortestGap(sent), `${id}: spacing`).toBeGreaterThanOrEqual(PLANS[id].spacingMs);
    expect(w.peak[id] ?? 0, `${id}: in flight`).toBeLessThanOrEqual(1);
  }
}

describe('collector: a healthy week', () => {
  it('fills every job once, then keeps the intervals; the counts per day', async () => {
    const w = new World();
    const store = memory();
    w.collector(store, 'a').start();
    await w.advance(7 * DAY);
    expectWithinLimits(w);
    const days = Object.fromEntries(SOURCES.map((id) => [id, perDay(w.of(id), 7)]));
    // the first fill: every job once within 15 minutes
    for (const id of SOURCES) expect(new Set(w.of(id).filter((s) => s.start < 15 * MIN).map((s) => s.key)).size).toBe(PLANS[id].jobs.length);
    expect(days.celestrak.every((n) => n >= 12 && n <= 14)).toBe(true);
    expect(days.horizons[0]).toBe(80);
    // the weekly tables are spread: no later day has more than the 41 daily ones and a share of the 39 others
    for (const n of days.horizons.slice(1)) expect(n).toBeLessThanOrEqual(41 + 7);
    expect(days.mmgis.every((n) => n <= 4)).toBe(true);
    expect(days.mast.every((n) => n <= 20)).toBe(true);
    const gap = (source: SourceId, match: string) => Math.min(...[...jobGaps(w.of(source))].filter(([k]) => k.includes(match)).map(([, g]) => g));
    expect(gap('celestrak', 'GROUP=active')).toBeGreaterThanOrEqual(3 * HOUR);
    expect(gap('celestrak', 'debris')).toBeGreaterThanOrEqual(12 * HOUR);
    expect(Math.min(...jobGaps(w.of('horizons')).values())).toBeGreaterThanOrEqual(DAY);
    expect(gap('mmgis', '')).toBeGreaterThanOrEqual(12 * HOUR);
    expect(gap('mast', '')).toBeGreaterThanOrEqual(DAY);
    expect(w.log).toEqual([]);
  });

  it('after the first round a long Horizons table comes every 7 days, a short one every day', async () => {
    const w = new World();
    w.collector(memory(), 'a', ['horizons']).start();
    await w.advance(15 * DAY);
    const of = (cmd: string) => w.of('horizons').filter((s) => s.url.includes(`COMMAND=%27${cmd}%27`)).map((s) => s.start);
    const jupiter = of('599');
    for (let i = 2; i < jupiter.length; i++) expect(jupiter[i] - jupiter[i - 1]).toBeGreaterThan(5.9 * DAY);
    expect(jupiter.length).toBeLessThanOrEqual(4);
    expect(of('-85').length).toBeGreaterThanOrEqual(14);
    expectWithinLimits(w);
  });

  it('sends a GET with the user agent, no redirects followed, and the answer is stored', async () => {
    const w = new World();
    const store = memory();
    w.collector(store, 'a').start();
    await w.advance(5000);
    expect(w.of('celestrak')[0].init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { 'user-agent': 'test' } });
    const r = store.read('celestrak', celestrakKey('active'));
    expect(new TextDecoder().decode(store.load(celestrakKey('active'))!.body)).toContain('ZARYA');
    expect(r.storedAt).toBe(T0 + 2000);
    expect(r.nextAt).toBeGreaterThanOrEqual(T0 + 2000 + 3 * HOUR);
  });
});

describe('collector: a source in trouble is left alone', () => {
  const refused = (init: ResponseInit = {}) => () => new Response('Forbidden', { status: 403, ...init });
  const cases: [string, () => Answer][] = [
    ['403', refused()], ['404', () => new Response('No GP data found', { status: 404 })], ['redirect', () => new Response(null, { status: 302, headers: { location: 'https://celestrak.org/x' } })],
    ['500', () => new Response('', { status: 500 })], ['a 200 with text', () => new Response('Invalid query')], ['an empty list', () => new Response('[]')], ['timeout', () => 'hang'], ['unreachable', () => 'unreachable'],
  ];
  it.each(cases)('CelesTrak, %s: one request, 6 h of silence for all groups, then one every 24 h', async (_name, a) => {
    const w = new World(only('celestrak', a));
    w.collector(memory(), 'a', ['celestrak', 'mmgis']).start();
    await w.advance(4 * DAY);
    const at = w.of('celestrak').map((s) => s.start);
    expect(at.length).toBeGreaterThanOrEqual(4);
    expect(at.length).toBeLessThanOrEqual(5);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(6 * HOUR);
    for (let i = 2; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(24 * HOUR);
    expect(w.log.filter((l) => l.startsWith('CelesTrak'))).toHaveLength(at.length);
    expect(w.log[0]).toMatch(/^CelesTrak .*; stopped until 2026-12-23T16:/);
    expect(w.of('mmgis').length).toBeGreaterThan(10); // the others go on
  });

  it('a longer Retry-After wins, a shorter one does not', async () => {
    const run = async (ra: string) => {
      const w = new World(only('celestrak', refused({ headers: { 'retry-after': ra } })));
      w.collector(memory(), 'a', ['celestrak']).start();
      await w.advance(3 * DAY);
      return w.of('celestrak')[1].start;
    };
    expect(await run(String(2 * 86_400))).toBeGreaterThanOrEqual(2 * DAY);
    expect(await run('60')).toBeGreaterThanOrEqual(6 * HOUR);
  });

  it.each([403, 200])('"has not updated since your last download" (%i) holds that group only, for its interval', async (status) => {
    const w = new World((u) => (u.includes('GROUP=active') ? new Response('GP data has not updated since your last successful download of GROUP=active.', { status }) : good(u)));
    w.collector(memory(), 'a').start();
    await w.advance(DAY);
    expect(new Set(w.of('celestrak').slice(0, 4).map((s) => s.key)).size).toBe(4);
    expect(jobGaps(w.of('celestrak')).get('https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json')).toBeGreaterThanOrEqual(3 * HOUR);
    expect(w.log).toEqual([]);
  });

  it('a success after a hold starts the holds from the beginning', async () => {
    let bad = true;
    const w = new World(only('celestrak', (u) => (bad ? new Response('', { status: 500 }) : good(u))));
    w.collector(memory(), 'a').start();
    await w.advance(5 * HOUR);
    bad = false;
    await w.advance(4 * HOUR);
    bad = true;
    const before = w.of('celestrak').length;
    expect(before).toBeGreaterThanOrEqual(4);
    await w.advance(DAY);
    const at = w.of('celestrak').slice(before).map((s) => s.start);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(6 * HOUR);
    expect(at[1] - at[0]).toBeLessThan(7 * HOUR);
  });

  it('Horizons down: 1 h, doubling to 24 h', async () => {
    const w = new World(only('horizons', () => new Response('', { status: 503 })));
    w.collector(memory(), 'a').start();
    await w.advance(7 * DAY);
    const at = w.of('horizons').map((s) => s.start);
    expect(at.slice(1).map((t, i) => Math.floor((t - at[i]) / HOUR))).toEqual([1, 2, 4, 8, 16, 24, 24, 24, 24, 24]);
  });

  it('Horizons without a table for one target: the others go on and that one waits its interval', async () => {
    const w = new World((u) => (u.includes('%27-61%27') ? new Response('{"result":"No ephemeris for target"}') : good(u)));
    w.collector(memory(), 'a').start();
    await w.advance(3 * DAY - HOUR);
    expect(w.of('horizons').filter((s) => s.url.includes('%27-61%27'))).toHaveLength(3);
    expect(new Set(w.of('horizons').map((s) => s.key)).size).toBe(80);
    expect(w.log).toEqual([]);
  });

  it('three such answers in a row are the service, not the targets', async () => {
    const w = new World(only('horizons', () => new Response('{"result":"No ephemeris for target"}')));
    w.collector(memory(), 'a').start();
    await w.advance(50 * MIN);
    expect(w.of('horizons')).toHaveLength(3);
    await w.advance(7 * DAY);
    expectWithinLimits(w);
  });

  it('the targets refused in such a spell are asked again after the hold, and then all others', async () => {
    let bad = true;
    const w = new World(only('horizons', (u) => (bad ? new Response('{"result":"No ephemeris for target"}') : good(u))));
    w.collector(memory(), 'a', ['horizons']).start();
    await w.advance(10 * MIN);
    const refused = w.of('horizons').map((s) => s.key);
    expect(refused).toHaveLength(3);
    bad = false;
    await w.advance(2 * HOUR);
    expect(w.of('horizons')).toHaveLength(3 + 80);
    const later = w.of('horizons').slice(3).map((s) => s.key);
    for (const k of refused) expect(later).toContain(k);
    expectWithinLimits(w);
  });

  it.each(['{"error":"overloaded"}', '{"message":"try later","code":400}'])('Horizons with only %s (200) is the service: one request, a hold, and every table right after it', async (text) => {
    let bad = true;
    const w = new World(only('horizons', (u) => (bad ? new Response(text) : good(u))));
    w.collector(memory(), 'a', ['horizons']).start();
    await w.advance(30 * MIN);
    expect(w.of('horizons')).toHaveLength(1);
    expect(w.log).toEqual([expect.stringMatching(/^JPL Horizons sent an unusable answer; stopped until/)]);
    bad = false;
    await w.advance(2 * HOUR);
    expect(new Set(w.of('horizons').map((s) => s.key)).size).toBe(80);
  });

  it('a weekly table that is refused is asked again after a day while none is stored, and in its week when one is', async () => {
    let bad = true;
    const w = new World((u) => (bad && u.includes('%27599%27') ? new Response('{"result":"No ephemeris for target"}') : good(u)));
    w.collector(memory(), 'a', ['horizons']).start();
    const jupiter = () => w.of('horizons').filter((s) => s.url.includes('%27599%27')).map((s) => s.start);
    await w.advance(2.5 * DAY);
    expect(jupiter()).toHaveLength(3);
    bad = false;
    await w.advance(DAY); // now there is one
    const n = jupiter().length;
    bad = true;
    await w.advance(9 * DAY);
    expect(jupiter().length - n).toBeLessThanOrEqual(2);
    expectWithinLimits(w);
  }, 20_000);

  it('a table that always fails does not keep the other targets from being asked', async () => {
    const w = new World((u) => (u.includes('%27-121%27') ? new Response('', { status: 500 }) : good(u)));
    w.collector(memory(), 'a').start();
    await w.advance(2 * HOUR);
    expect(new Set(w.of('horizons').map((s) => s.key)).size).toBe(80);
  });
});

describe('collector: restarts, crashes and several processes', () => {
  const scenarios: [string, (u: string) => Answer][] = [['healthy', good], ['down', () => 'hang'], ['always 403', () => new Response('no', { status: 403 })], ['unreachable', () => 'unreachable']];
  it.each(scenarios)('%s for 7 days, two processes on one file, one of them killed and started again every few minutes', async (name, a) => {
    const path = file();
    const w = new World(a);
    const open: (RelayStore | undefined)[] = [];
    let runs = 0;
    // a process that is killed runs nothing more: no outcome is written and the lease is not freed
    const boot = (slot: number, kill: boolean) => {
      open[slot] = openSqliteStore(path, { durable: false });
      const proc = { dead: false };
      const store = open[slot]!;
      const c = w.collector({ ...store, transact: (fn) => { if (proc.dead) throw new Error('killed'); return store.transact(fn); } }, `${slot}-${runs++}`);
      c.start();
      return () => {
        if (kill) proc.dead = true;
        c.stop();
        store.close();
      };
    };
    const ends = [boot(0, true), boot(1, true)];
    for (let i = 0; w.mono < 7 * DAY; i++) {
      await w.advance(7 * MIN + (i % 5) * 41_000);
      ends[i % 2]();
      ends[i % 2] = boot(i % 2, i % 3 !== 0);
    }
    ends.forEach((e) => e());
    expectWithinLimits(w);
    const active = jobGaps(w.of('celestrak')).get('https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json');
    expect(active).toBeGreaterThanOrEqual(3 * HOUR);
    const debris = [...jobGaps(w.of('celestrak'))].filter(([k]) => k.includes('debris')).map(([, g]) => g);
    if (name === 'healthy') {
      expect(Math.min(...debris)).toBeGreaterThanOrEqual(12 * HOUR);
      expect(Math.min(...jobGaps(w.of('horizons')).values())).toBeGreaterThanOrEqual(DAY - 1);
      for (const id of SOURCES) expect(new Set(w.of(id).map((s) => s.key)).size).toBe(PLANS[id].jobs.length);
    } else expect(w.of('celestrak').length).toBeLessThanOrEqual(7 * 4);
    if (process.env.SIM_COUNTS) console.log(name, Object.fromEntries(SOURCES.map((id) => [id, perDay(w.of(id), 7).join(' ') + ` busiest ${busiestDay(w.of(id))}`])));
  }, 120_000);

  it('stopped and started every 40 s while the source hangs: each job once in its interval, at most', async () => {
    const w = new World(() => 'hang');
    const store = memory();
    for (let i = 0; w.mono < 11 * HOUR; i++) {
      const c = w.collector(store, `p${i}`);
      c.start();
      await w.advance(40_000);
      c.stop();
    }
    expectWithinLimits(w);
    expect(w.of('celestrak').length).toBeLessThanOrEqual(4 + 3);
    expect(Math.min(...jobGaps(w.of('celestrak')).values())).toBeGreaterThanOrEqual(3 * HOUR);
    expect(w.of('horizons').length).toBeLessThanOrEqual(80);
    expect(w.of('mmgis').length).toBeLessThanOrEqual(2);
  });

  it('a crash after the claim counts as an attempt and is not repeated on restart', async () => {
    const w = new World(() => 'hang');
    const store = memory();
    let dead = false;
    w.collector({ ...store, transact: (fn) => { if (dead) throw new Error('killed'); return store.transact(fn); } }, 'a').start();
    await w.advance(1000);
    dead = true;
    expect(w.of('celestrak').map((s) => s.url)).toEqual(['https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json']);
    expect(store.transact((tx) => tx.attempts('celestrak', 0))).toEqual([T0]);
    w.answer = good;
    w.collector(store, 'b').start();
    await w.advance(2 * HOUR);
    const sent = w.of('celestrak');
    expect(sent.filter((s) => s.url.includes('active'))).toHaveLength(1);
    expect(sent).toHaveLength(4);
    // the dead one's request may still have been going on: the next waits until it cannot be
    expect(sent[1].start).toBeGreaterThanOrEqual(REQUEST_TIMEOUT_MS + PLANS.celestrak.spacingMs);
  });

  it('only the holder of the lease collects; the other one takes over when it ends', async () => {
    const w = new World();
    const store = memory();
    const a = w.collector(store, 'a');
    a.start();
    w.collector(store, 'b').start();
    await w.advance(HOUR);
    expect(store.transact((tx) => tx.lease())?.owner).toBe('a');
    expect(w.of('celestrak')).toHaveLength(4);
    a.stop();
    await w.advance(6 * MIN);
    expect(store.transact((tx) => tx.lease())?.owner).toBe('b');
    await w.advance(3 * HOUR);
    expect(w.of('celestrak')).toHaveLength(5);
  });
});

describe('collector: a store that does not work means no request', () => {
  it('cannot be written: nothing is sent, one line, and it goes on when it works again', async () => {
    const w = new World();
    const store = memory();
    let broken = true;
    w.collector({ ...store, transact: (fn) => { if (broken) throw new Error('disk full'); return store.transact(fn); } }, 'a').start();
    await w.advance(2 * HOUR);
    expect(w.sent).toHaveLength(0);
    expect(w.log).toEqual([expect.stringMatching(/nothing is collected.*disk full/)]);
    broken = false;
    await w.advance(5 * MIN);
    expect(w.sent.length).toBeGreaterThan(4);
  });

  it('an outcome that cannot be written keeps its source quiet until it is: a 403 is never followed by the next group', async () => {
    const w = new World(only('celestrak', () => new Response('no', { status: 403 })));
    const store = memory();
    let broken = false;
    w.collector({ ...store, transact: (fn) => { if (broken) throw new Error('locked'); return store.transact(fn); } }, 'a').start();
    await w.advance(1000);
    broken = true;
    await w.advance(20 * MIN);
    broken = false;
    await w.advance(5 * HOUR);
    expect(w.of('celestrak')).toHaveLength(1);
  });

  it('a commit that fails sends nothing', async () => {
    const w = new World();
    const store = memory();
    w.collector({ ...store, transact: (fn) => { store.transact(fn); throw new Error('commit failed'); } }, 'a').start();
    await w.advance(HOUR);
    expect(w.sent).toHaveLength(0);
  });
});

describe('collector: outcomes are not lost', () => {
  const forbidden = only('celestrak', () => new Response('no', { status: 403 }));

  it('an outcome that is waiting to be written is written by stop()', async () => {
    const w = new World(forbidden);
    const store = memory();
    let broken = false;
    const c = w.collector({ ...store, transact: (fn) => { if (broken) throw new Error('locked'); return store.transact(fn); } }, 'a', ['celestrak']);
    c.start();
    await w.advance(1000);
    broken = true;
    await w.advance(MIN); // the 403 has arrived and cannot be written
    broken = false;
    c.stop();
    expect(store.transact((tx) => tx.source('celestrak'))).toMatchObject({ failures: 1 });
    expect(store.transact((tx) => tx.lease())).toBeUndefined();
    expect(w.log.at(-1)).toMatch(/^CelesTrak answered 403; stopped until/);
    w.collector(store, 'b', ['celestrak']).start();
    await w.advance(5 * HOUR);
    expect(w.of('celestrak')).toHaveLength(1);
  });

  it('an outcome that arrives after another process took the lease still holds the source', async () => {
    const w = new World(forbidden, 30_000);
    const store = memory();
    w.collector(store, 'a', ['celestrak']).start();
    await w.advance(1000);
    store.transact((tx) => tx.setLease({ owner: 'b', expiresAt: w.now() + 5 * MIN }));
    await w.advance(MIN);
    expect(store.transact((tx) => tx.source('celestrak'))!.heldUntil).toBeGreaterThan(w.now() + 5.9 * HOUR);
    await w.advance(5 * HOUR);
    expect(w.of('celestrak')).toHaveLength(1);
  });

  it('an answer keeps the time it arrived, however late it is written', async () => {
    const w = new World();
    const store = memory();
    let broken = false;
    w.collector({ ...store, transact: (fn) => { if (broken) throw new Error('locked'); return store.transact(fn); } }, 'a', ['celestrak']).start();
    await w.advance(1000);
    broken = true;
    await w.advance(20 * MIN);
    broken = false;
    await w.advance(5 * MIN);
    expect(store.read('celestrak', celestrakKey('active')).storedAt).toBe(T0 + 2000);
  });

  it('a busy or sleeping program does not turn an answer into a timeout', async () => {
    // the answer comes in the same turn as the late timer, after it
    const w = new World(good, REQUEST_TIMEOUT_MS + 500);
    const store = memory();
    w.collector(store, 'a', ['celestrak']).start();
    await w.advance(1000);
    w.stall(90_000);
    await w.advance(5000);
    expect(store.read('celestrak', celestrakKey('active')).storedAt).toBeDefined();
    expect(w.log).toEqual([]);
  });

  it('an answer that is there when the timer fires is read first; a second stall is given back too', async () => {
    const short = new World(good, REQUEST_TIMEOUT_MS + 400);
    short.collector(memory(), 'a', ['celestrak']).start();
    await short.advance(REQUEST_TIMEOUT_MS - 400);
    short.stall(900);
    await short.advance(500);
    const twice = new World(good, 130_500);
    twice.collector(memory(), 'a', ['celestrak']).start();
    await twice.advance(REQUEST_TIMEOUT_MS + 100);
    twice.stall(70_000);
    await twice.advance(5000);
    for (const w of [short, twice]) {
      expect(w.of('celestrak')[0].end).toBeLessThan(Infinity);
      expect(w.log).toEqual([]);
    }
  });

  it('a download that a stall interrupted gets the lost time back; one that never answers is still a timeout', async () => {
    const w = new World(good, 100_000);
    const store = memory();
    w.collector(store, 'a', ['celestrak']).start();
    await w.advance(1000);
    w.stall(95_000);
    await w.advance(10_000);
    expect(store.read('celestrak', celestrakKey('active')).storedAt).toBeDefined();
    const hung = new World(() => 'hang');
    hung.collector(memory(), 'a', ['celestrak']).start();
    await hung.advance(1000);
    hung.stall(95_000);
    await hung.advance(2 * MIN);
    expect(hung.log).toEqual([expect.stringMatching(/did not answer in time/)]);
  });
});

describe('collector: only an answer the engine can read replaces a good one', () => {
  const sat = (over = {}) => ({ OBJECT_NAME: 'X', NORAD_CAT_ID: 1, MEAN_MOTION: '15.1', BSTAR: 0, ...over });
  const hz = (...rows: string[]) => JSON.stringify({ result: `x\n$$SOE\n${rows.join('\n')}\n$$EOE\ny` });
  const row = '2461398.5, A.D. 2026, 1.0E+05, 2, 3, 4, 5, 6,';
  const cases: [SourceId, string, string][] = [
    ['celestrak', JSON.stringify([sat(), sat({ MEAN_MOTION: 1 })]), 'ok'], ['celestrak', JSON.stringify([sat({ NORAD_CAT_ID: 'x' }), sat()]), 'failed'], ['celestrak', JSON.stringify([sat({ BSTAR: null })]), 'failed'],
    ['celestrak', '[{"MEAN_MOTION":15}]', 'failed'], ['celestrak', '[null]', 'failed'], ['celestrak', JSON.stringify([...Array(30).fill(sat()), sat({ BSTAR: undefined })]), 'ok'],
    ['horizons', hz(row, row), 'ok'], ['horizons', hz(row), 'refused'], ['horizons', hz(row, '2461398.5, A.D., 1, 2, n.a., 4, 5, 6,'), 'refused'], ['horizons', hz(row, '2461398.5, A.D., 1, 2,'), 'refused'],
    ['horizons', '{"result":"$$EOE $$SOE"}', 'refused'], ['horizons', '{"error":"x"}', 'failed'], ['horizons', '<html>', 'failed'],
    ['mmgis', '{"type":"FeatureCollection","features":[]}', 'failed'], ['mmgis', '{"type":"FeatureCollection","features":[{"properties":{"sol":1,"lat":-9999,"lon":2}}]}', 'failed'],
    ['mmgis', '{"type":"FeatureCollection","features":[{"properties":{"sol":1},"geometry":{"coordinates":[77,18]}}]}', 'ok'],
    ['mast', '{"status":"COMPLETE","data":[]}', 'ok'], ['mast', '{"status":"COMPLETE","data":[null]}', 'failed'], ['mast', '{"status":"ERROR","data":[]}', 'failed'],
  ];
  it.each(cases)('%s %s: %s', (id, body, verdict) => {
    expect(PLANS[id].judge(200, new TextEncoder().encode(body))).toBe(verdict);
  });

  it('a damaged answer leaves the stored one alone', async () => {
    let bad = false;
    const w = new World((u) => (bad ? new Response('[{"OBJECT_NAME":"X"}]') : good(u)));
    const store = memory();
    w.collector(store, 'a', ['celestrak']).start();
    await w.advance(HOUR);
    bad = true;
    await w.advance(DAY);
    expect(store.read('celestrak', celestrakKey('active')).storedAt).toBe(T0 + 2000);
  });
});

describe('collector: a target whose record has ended', () => {
  it('is not asked once its window would pass the end, and does not count as due', async () => {
    const at = (day: string) => Date.parse(`${day}T10:00:00Z`);
    const run = async (day: string) => {
      const w = new World();
      w.wallOffset = at(day);
      const store = memory();
      w.collector(store, 'a', ['horizons']).start();
      await w.advance(20 * MIN);
      return { asked: w.sent.some((s) => s.url.includes('%27120065803%27')), n: w.sent.length, next: nextRuns(store, [PLANS.horizons], w.now())[0].at - w.now() };
    };
    const target = HORIZONS_TARGETS.find((r) => r[0] === '120065803')!;
    const last = new Date(Date.parse('2027-06-30T00:00:00Z') - Math.ceil(target[4] / DAY) * DAY).toISOString().slice(0, 10);
    expect(await run(last)).toMatchObject({ asked: true, n: 80 });
    const after = await run('2027-07-01');
    expect(after).toMatchObject({ asked: false, n: 79 });
    expect(after.next).toBeGreaterThan(20 * HOUR);
  });
});

describe('collector: a clock that is set causes no request', () => {
  it('tables collected while the clock was a year ahead are collected again within a day, each target at most once a day, inside cap and spacing', async () => {
    const w = new World();
    w.wallOffset += 365 * DAY;
    const store = memory();
    w.collector(store, 'a', ['horizons']).start();
    await w.advance(HOUR);
    w.wallOffset -= 365 * DAY;
    await w.advance(DAY + HOUR);
    expect(w.sent).toHaveLength(160);
    expect(Math.min(...jobGaps(w.sent).values())).toBeGreaterThanOrEqual(DAY - 2000);
    expectWithinLimits(w);
    for (const t of store.transact((tx) => tx.storedTimes()).values()) expect(t).toBeLessThanOrEqual(w.now());
    await w.advance(DAY);
    expect(w.sent.length).toBeLessThanOrEqual(160 + 48); // back to the usual schedule
  });

  for (const [name, jump] of [['a day ahead', DAY], ['a year ahead', 365 * DAY], ['two hours ahead', 2 * HOUR], ['a day back', -DAY], ['a year back', -365 * DAY]] as const) {
    it(`${name}, while it runs`, async () => {
      const plain = new World();
      plain.collector(memory(), 'a').start();
      const w = new World();
      const store = memory();
      w.collector(store, 'a').start();
      w.collector(store, 'b').start(); // a second one that waits for the lease sees the same jump
      for (const x of [plain, w]) await x.advance(5 * HOUR);
      w.wallOffset += jump;
      for (const x of [plain, w]) await x.advance(DAY);
      expectWithinLimits(w);
      for (const id of SOURCES.filter((x) => x !== 'horizons')) expect(w.of(id).length, id).toBeLessThanOrEqual(plain.of(id).length);
      // the weekday of the weekly tables follows the calendar, so some come on another day, never within a day of the last time
      expect(Math.min(...jobGaps(w.of('horizons')).values())).toBeGreaterThanOrEqual(DAY - 2000);
      expect(jobGaps(w.of('celestrak')).get('https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json')).toBeGreaterThanOrEqual(3 * HOUR - 2000);
      expect(w.of('celestrak').length).toBeGreaterThan(12); // it goes on
    });
  }

  it('the holder dies as the clock jumps ahead: the one that takes over keeps the waits', async () => {
    const w = new World();
    const store = memory();
    const a = w.collector(store, 'a');
    a.start();
    w.collector(store, 'b').start();
    await w.advance(HOUR);
    const before = w.sent.length;
    a.stop();
    w.wallOffset += DAY;
    await w.advance(HOUR);
    expect(w.sent).toHaveLength(before);
  });

  it('back while no collector runs: found at the next start, the waits stay', async () => {
    const w = new World();
    const store = memory();
    const a = w.collector(store, 'a');
    a.start();
    await w.advance(HOUR);
    a.stop();
    const before = w.of('celestrak').length;
    w.wallOffset -= 30 * DAY;
    w.collector(store, 'b').start();
    await w.advance(1.9 * HOUR);
    expect(w.of('celestrak')).toHaveLength(before);
    await w.advance(20 * MIN);
    expect(w.of('celestrak')).toHaveLength(before + 1);
  });
});
