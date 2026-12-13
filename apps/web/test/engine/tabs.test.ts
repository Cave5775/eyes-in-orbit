import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { engineConfig } from '../../src/engine/config';
import { bodies } from '../../src/engine/connectors/bodies';
import { defaultConnectors } from '../../src/engine/connectors/all';
import { createCelestrak } from '../../src/engine/connectors/celestrak';
import { dsn } from '../../src/engine/connectors/dsn';
import { issRest } from '../../src/engine/connectors/iss-rest';
import { createSpacetrack } from '../../src/engine/connectors/spacetrack';
import { CONNECTOR_SYNC, FORWARDED_EVENTS, mergeHealth } from '../../src/engine/follow';
import { LEADER_LOCK, Leadership, PEER_TTL_MS, PROTOCOL, TABS_CHANNEL, parseWire } from '../../src/engine/leader';
import { engineConfig as cfg } from '../../src/engine/config';
import { Http } from '../../src/engine/http';
import { Hub } from '../../src/engine/hub';
import { Scheduler, type Connector } from '../../src/engine/scheduler';
import { systemClock } from '../../src/engine/clock';
import { readOnlyKv } from '../../src/engine/store';
import { Credentials } from '../../src/engine/credentials';
import { Limiter } from '../../src/engine/net/limiter';
import { inProcessLock } from '../../src/engine/net/lock';
import { MemoryKv } from '../../src/engine/store';
import { newWorld, openTab, type Tab, type World } from '../tabs';

const HOUR = 3600_000;
const sub = (t: Tab, topic: string) => t.send({ kind: 'client', msg: { op: 'subscribe', topics: [topic] } });
const unsub = (t: Tab, topic: string) => t.send({ kind: 'client', msg: { op: 'unsubscribe', topics: [topic] } });
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const kinds = (t: Tab, type: string) => t.events().filter((e) => e.type === type).length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** open the tabs one after the other (the first one leads), start their streams */
async function open(world: World, ids: string[], over: Parameters<typeof openTab>[2] = {}): Promise<Tab[]> {
  const tabs: Tab[] = [];
  for (const id of ids) {
    const t = openTab(world, id, over);
    await t.service.ready;
    t.send({ kind: 'start' });
    await advance(10);
    tabs.push(t);
  }
  return tabs;
}

describe('connector table', () => {
  it('has a row for every connector of the engine and none for a connector that is gone', () => {
    const credentials = new Credentials({ store: new MemoryKv(), limiter: new Limiter(new MemoryKv()) });
    const all = defaultConnectors({ credentials, withLock: inProcessLock() });
    expect(all.map((c) => c.id).sort()).toEqual(Object.keys(CONNECTOR_SYNC).sort());
    const config = engineConfig();
    for (const c of all) {
      const row = CONNECTOR_SYNC[c.id];
      expect(row.why, c.id).toBeTruthy();
      // local = no network; stub = never runs; memory = the data is not in the store; a topic-gated feed is never cached
      expect(row.kind === 'local', c.id).toBe(c.network === false);
      if (row.kind === 'stub') expect(c.stub?.(config) ?? (c.run ? undefined : 'no run'), c.id).toBeTruthy();
      else expect(c.stub?.(config), c.id).toBeUndefined();
      if (c.topic) expect(row.kind, c.id).toBe('memory');
      if (row.kind === 'memory') expect(row.events?.length, c.id).toBeGreaterThan(0);
      else expect(row.events, c.id).toBeUndefined();
    }
    expect([...FORWARDED_EVENTS].sort()).toEqual(['dsn', 'iss.arrays', 'iss.fix', 'iss.telemetry']);
  });
});

describe('one tab polls', () => {
  it('a lone tab leads at once, with no wait', async () => {
    const world = newWorld();
    const [a] = await open(world, ['A'], { connectors: [bodies, dsn] });
    expect(world.locks.holder(LEADER_LOCK)).toBe('A');
    await advance(2000);
    expect(a.calls('dsn')).toBeGreaterThan(0);
  });

  it('the second tab does not request anything and still shows the DSN snapshots, and the third too', async () => {
    const world = newWorld();
    const [a, b, c] = await open(world, ['A', 'B', 'C'], { connectors: [bodies, dsn] });
    await advance(60_000);
    expect(a.calls('dsn')).toBeGreaterThan(8);
    expect(b.fetchMock).not.toHaveBeenCalled();
    expect(c.fetchMock).not.toHaveBeenCalled();
    for (const t of [b, c]) {
      expect((await t.rpc('dsn')).links.length).toBeGreaterThan(0);
      expect(Math.abs(kinds(t, 'dsn') - kinds(a, 'dsn'))).toBeLessThanOrEqual(1);
    }
    // the entity attributes derived from the snapshot are the same in every tab
    const tracked = async (t: Tab) => (await t.rpc('entities')).entities.filter((e: any) => e.attrs?.dish != null).map((e: any) => e.id).sort();
    expect(await tracked(b)).toEqual(await tracked(a));
  });

  it('DSN requests over an hour stay at the one-tab number with two and three tabs, and a follower gets every snapshot', async () => {
    const counts: number[] = [];
    for (const n of [1, 2, 3]) {
      const world = newWorld();
      const tabs = await open(world, ['A', 'B', 'C'].slice(0, n), { connectors: [dsn] });
      await advance(HOUR);
      counts.push(tabs.reduce((s, t) => s + t.calls('dsn'), 0));
      expect(tabs.slice(1).every((t) => t.calls('dsn') === 0)).toBe(true);
      for (const t of tabs.slice(1)) expect(Math.abs(kinds(t, 'dsn') - kinds(tabs[0], 'dsn'))).toBeLessThanOrEqual(1);
      expect(await (await Promise.resolve(new Limiter(world.kv, { withLock: world.withLock }))).status('dsn')).toMatchObject({ cap: 800 });
      await Promise.all(tabs.map((t) => t.service.stop()));
    }
    expect(counts[0]).toBeGreaterThan(650);
    expect(counts[0]).toBeLessThan(800); // under the cap: never limited
    expect(counts[1]).toBe(counts[0]);
    expect(counts[2]).toBe(counts[0]);
  });

  it('a follower sends nothing on the channel that the leader did not send (no rebroadcast)', async () => {
    const world = newWorld();
    await open(world, ['A', 'B'], { connectors: [dsn] });
    await advance(30_000);
    const sent = world.bus.log.filter((m) => m.name === TABS_CHANNEL);
    expect(sent.some((m) => m.data.t === 'event' && m.from === 'A')).toBe(true);
    expect(sent.filter((m) => ['event', 'ran', 'health', 'snapshot'].includes(m.data.t) && m.from !== 'A')).toEqual([]);
  });

  it('a tab that opens later gets the current state from the leader at once, without a request', async () => {
    const world = newWorld();
    const [a] = await open(world, ['A'], { connectors: [dsn, issRest] });
    sub(a, 'iss');
    await advance(20_000);
    const b = openTab(world, 'B', { connectors: [dsn, issRest] });
    await b.service.ready;
    sub(b, 'iss');
    b.send({ kind: 'start' });
    await advance(50);
    expect(b.fetchMock).not.toHaveBeenCalled();
    expect((await b.rpc('dsn')).links.length).toBeGreaterThan(0);
    expect((await b.rpc('iss')).fix).toMatchObject({ latitude: 10 });
    expect(b.events().some((e) => e.type === 'iss.fix')).toBe(true);
    expect((await b.rpc('health')).connectors.find((c: any) => c.id === 'dsn')).toMatchObject({ status: 'ok' });
  });
});

describe('health in a follower', () => {
  it("shows the leader's status, last run and limits, not idle, and marks a silent leader", async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { connectors: [bodies, dsn] });
    await advance(40_000);
    const h = (await b.rpc('health')).connectors.find((c: any) => c.id === 'dsn');
    const own = (await a.rpc('health')).connectors.find((c: any) => c.id === 'dsn');
    expect(h).toMatchObject({ status: 'ok', runs: expect.any(Number) });
    expect(h.runs).toBeGreaterThan(5);
    expect(h.lastOkAt).toBeGreaterThan(Date.now() - 15_000);
    expect(h.limit).toMatchObject({ cap: 800 });
    expect(own.runs - h.runs).toBeLessThanOrEqual(8);
    // the leader's worker freezes: no more messages, the lock stays
    world.bus.muted.add('A');
    await advance(30_000);
    const stale = (await b.rpc('health')).connectors.find((c: any) => c.id === 'dsn');
    expect(stale.note).toMatch(/has not answered/);
    expect(world.locks.holder(LEADER_LOCK)).toBe('A'); // never two tabs polling
  });

  it('mergeHealth keeps a local connector own record and passes through without a leader', () => {
    const own = [{ id: 'bodies', status: 'ok', runs: 1 }, { id: 'dsn', status: 'idle', runs: 0 }] as any;
    const leader = [{ id: 'bodies', status: 'error', runs: 9 }, { id: 'dsn', status: 'ok', runs: 5 }] as any;
    expect(mergeHealth(own, leader).map((h) => h.status)).toEqual(['ok', 'ok']);
    expect(mergeHealth(own, undefined)).toBe(own);
  });
});

describe('takeover', () => {
  it('the next tab polls when the leader closes, one request per interval and none from the closed tab', async () => {
    const world = newWorld();
    const [a, b, c] = await open(world, ['A', 'B', 'C'], { connectors: [dsn] });
    await advance(30_000);
    const before = a.calls('dsn');
    await a.service.stop();
    await advance(1);
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
    const times: number[] = [];
    b.fetchMock.mockImplementation(async () => { times.push(Date.now()); return new Response((await import('../tabs')).DSN_XML); });
    await advance(60_000);
    expect(a.calls('dsn')).toBe(before);
    expect(c.fetchMock).not.toHaveBeenCalled();
    expect(times.length).toBeGreaterThan(8);
    expect(times.length).toBeLessThan(14); // no burst: the interval is 5 s
    expect(Math.min(...times.slice(1).map((t, i) => t - times[i]))).toBeGreaterThanOrEqual(4000); // the limiter's persisted spacing holds
    // C follows B now
    const snapshots = kinds(c, 'dsn');
    await advance(20_000);
    expect(kinds(c, 'dsn')).toBeGreaterThan(snapshots);
  });

  it('a leader that crashed without saying goodbye hands over as soon as the browser frees its lock', async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { connectors: [dsn] });
    await advance(20_000);
    world.bus.muted.add('A');
    world.locks.kill('A');
    await advance(10_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
    expect(b.calls('dsn')).toBeGreaterThan(0);
    expect(a.calls('dsn')).toBeGreaterThan(0);
  });

  it('a follower promoted keeps the cached connector data and does not re-request a fresh cache row', async () => {
    const world = newWorld();
    const answer = () => new Response(readFileSync(new URL('../fixtures/celestrak-stations.json', import.meta.url), 'utf8'), { status: 200 });
    const [a, b] = await open(world, ['A', 'B'], { answer, connectors: [createCelestrak()] });
    await advance(90_000);
    expect(a.calls('celestrak')).toBeGreaterThan(0);
    const ids = async (t: Tab) => (await t.rpc('entities')).entities.map((e: any) => e.id);
    expect(await ids(b)).toContain('sat-25544'); // read from the store, no request of its own
    expect(b.fetchMock).not.toHaveBeenCalled();
    await a.service.stop();
    await advance(60_000);
    expect(b.calls('celestrak')).toBe(0); // the cached rows are fresh: nothing to fetch
    expect(await ids(b)).toContain('sat-25544');
  });
});

describe('topics', () => {
  it('the leader polls the ISS for a subscription in another tab and stops when it unsubscribes', async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { connectors: [issRest] });
    await advance(20_000);
    expect(a.calls('wheretheiss')).toBe(0); // nobody wants it
    sub(b, 'iss');
    await advance(10_000);
    const n = a.calls('wheretheiss');
    expect(n).toBeGreaterThan(2);
    expect(b.fetchMock).not.toHaveBeenCalled();
    expect(b.events().filter((e) => e.type === 'iss.fix').length).toBeGreaterThan(2);
    expect(kinds(a, 'iss.fix')).toBe(0); // A's own page did not subscribe
    unsub(b, 'iss');
    await advance(20_000);
    const stopped = a.calls('wheretheiss');
    await advance(20_000);
    expect(a.calls('wheretheiss')).toBe(stopped);
  });

  it('a subscribed tab that vanishes without saying goodbye stops the feed after the beat expiry', async () => {
    const world = newWorld();
    const [a, b, c] = await open(world, ['A', 'B', 'C'], { connectors: [issRest] });
    sub(b, 'iss');
    await advance(10_000);
    expect(a.calls('wheretheiss')).toBeGreaterThan(2);
    world.bus.muted.add('B'); // crashed: no bye, no more beats (its lock is not the leader lock, so nothing else frees it)
    await advance(PEER_TTL_MS + 12_000);
    const stopped = a.calls('wheretheiss');
    await advance(30_000);
    expect(a.calls('wheretheiss')).toBe(stopped);
    expect(c.fetchMock).not.toHaveBeenCalled();
  });

  it('a new leader learns the topics of the tabs that were already there', async () => {
    const world = newWorld();
    const [a, b, c] = await open(world, ['A', 'B', 'C'], { connectors: [issRest] });
    sub(c, 'iss');
    await advance(10_000);
    expect(a.calls('wheretheiss')).toBeGreaterThan(2);
    await a.service.stop();
    await advance(15_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
    expect(b.calls('wheretheiss')).toBeGreaterThan(2); // B itself never subscribed: it knows C's topic from C's beat
    const got = kinds(c, 'iss.fix');
    await advance(10_000);
    expect(kinds(c, 'iss.fix')).toBeGreaterThan(got);
  });

  it('a tab promoted with its own subscription polls at once', async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { connectors: [issRest] });
    sub(b, 'iss');
    await advance(5000);
    await a.service.stop();
    await advance(8000);
    expect(b.calls('wheretheiss')).toBeGreaterThan(2);
  });
});

describe('user actions', () => {
  const build = ({ credentials, fetch: f }: { credentials: any; fetch: typeof globalThis.fetch }) => [createSpacetrack({ credentials, fetch: f })];
  const answer = () => new Response('denied', { status: 401 });
  const save = (t: Tab) => t.rpc('saveCredentials', { spacetrackUser: 'me@example.org', spacetrackPassword: 'pw' });

  it('credentials saved in a follower re-run the connector once, in the leader only', async () => {
    // one tab: how many requests does saving the credentials cause?
    const solo = newWorld();
    const [only] = await open(solo, ['A'], { build, answer });
    await advance(10_000);
    const base = only.calls('spacetrack');
    await save(only);
    await advance(10_000);
    const perSave = only.calls('spacetrack') - base;
    expect(perSave).toBeGreaterThan(0);

    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { build, answer });
    await advance(10_000);
    const before = a.calls('spacetrack');
    await save(b);
    await advance(10_000);
    expect(a.calls('spacetrack') - before).toBe(perSave);
    expect(b.fetchMock).not.toHaveBeenCalled();
  });

  it('credentials saved in the leader reach the follower without a second run', async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { build, answer });
    await advance(10_000);
    await save(a);
    await advance(10_000);
    expect(b.fetchMock).not.toHaveBeenCalled();
    expect((await b.rpc('credentials')).find((c: any) => c.key === 'spacetrackUser')).toMatchObject({ set: true });
  });

  it("a minor-planet download's state reaches the other tabs, and a tab that stops reporting it stops counting", async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], {});
    // what the downloading tab announces (the tab downloads under the origin-wide lock, so a second request finds the data)
    const ch = world.bus.stranger(TABS_CHANNEL);
    ch.postMessage({ v: PROTOCOL, from: 'A', t: 'mp', status: { state: 'downloading', phase: 'downloading' } });
    await advance(50);
    expect((await b.rpc('minorPlanetsStatus')).state).toBe('downloading');
    expect(b.events().filter((e: any) => e.type === 'minorPlanets').pop()).toMatchObject({ status: { state: 'downloading' } });
    await advance(31_000); // no more reports: the sender is gone
    expect((await b.rpc('minorPlanetsStatus')).state).toBe('none');
    void a;
  });
});

describe('fallbacks', () => {
  it.each([
    ['no channel', { locks: 'on', channel: null }],
    ['no locks', { locks: null, channel: 'on' }],
    ['tabs off', null],
  ])('%s: every tab polls for itself, as before', async (_name, tabs) => {
    const world = newWorld();
    const mk = (id: string) => openTab(world, id, {
      connectors: [dsn],
      tabs: tabs === null ? null : { locks: tabs.locks === null ? null : world.locks.view(id), channel: tabs.channel === null ? null : world.bus.forTab(id), tabId: id, requirePersistent: false },
    });
    const [a, b] = [mk('A'), mk('B')];
    await Promise.all([a.service.ready, b.service.ready]);
    await advance(30_000);
    expect(a.calls('dsn')).toBeGreaterThan(1);
    expect(b.calls('dsn')).toBeGreaterThan(1);
    expect(world.locks.holder(LEADER_LOCK)).toBeUndefined();
  });

  it('a memory-only store (not shared) never coordinates', async () => {
    const world = newWorld();
    const mk = (id: string) => openTab(world, id, { connectors: [dsn], tabs: { locks: world.locks.view(id), channel: world.bus.forTab(id), tabId: id } });
    const [a, b] = [mk('A'), mk('B')];
    await Promise.all([a.service.ready, b.service.ready]);
    await advance(30_000);
    expect(a.calls('dsn')).toBeGreaterThan(1);
    expect(b.calls('dsn')).toBeGreaterThan(1);
  });

  it('a lock request that fails leaves the tab polling for itself', async () => {
    const world = newWorld();
    const t = openTab(world, 'A', {
      connectors: [dsn],
      tabs: { locks: { request: () => Promise.reject(new DOMException('no', 'SecurityError')) }, channel: world.bus.forTab('A'), tabId: 'A', requirePersistent: false },
    });
    await t.service.ready;
    await advance(10_000);
    expect(t.calls('dsn')).toBeGreaterThan(0);
  });
});

describe('messages from another version', () => {
  it('names carry the protocol version and a message of another version or shape is ignored', async () => {
    expect(LEADER_LOCK).toContain(`v${PROTOCOL}`);
    expect(TABS_CHANNEL).toContain(`v${PROTOCOL}`);
    expect(parseWire({ v: PROTOCOL + 1, from: 'x', t: 'bye' }, 'me')).toBeUndefined();
    expect(parseWire({ v: PROTOCOL, from: 'me', t: 'bye' }, 'me')).toBeUndefined();
    expect(parseWire({ v: PROTOCOL, from: 'x', t: 'launch-the-missiles' }, 'me')).toBeUndefined();
    expect(parseWire({ v: PROTOCOL, from: 'x', t: 'beat', role: 'follower', topics: 'iss' }, 'me')).toBeUndefined();
    expect(parseWire({ v: PROTOCOL, from: 'x', t: 'beat', role: 'follower', topics: ['iss'] }, 'me')).toMatchObject({ topics: ['iss'] });
    expect(parseWire(null, 'me')).toBeUndefined();

    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { connectors: [issRest] });
    const stranger = world.bus.stranger(TABS_CHANNEL);
    // a tab of another build on the same channel: wrong version, whatever it claims
    stranger.postMessage({ v: PROTOCOL + 1, from: 'old', t: 'beat', role: 'follower', topics: ['iss'] });
    stranger.postMessage({ v: PROTOCOL + 1, from: 'old', t: 'event', ev: { type: 'iss.fix', fix: { t: 1, latitude: 99, longitude: 0, altitudeKm: 1 } } });
    stranger.postMessage({ v: PROTOCOL, from: 'old', t: 'event', ev: { type: 'iss.fix' } });
    await advance(20_000);
    expect(a.calls('wheretheiss')).toBe(0); // its topic was not counted
    expect((await b.rpc('iss')).fix).toBeUndefined();
  });
});

describe('promotion while the engine starts', () => {
  it('a tab that gets the lock at any moment of its start ends up polling', async () => {
    for (const k of [0, 1, 2, 3, 4, 6, 9, 14, 20, 30, 45, 70, 110, 170]) {
      const world = newWorld();
      const [a] = await open(world, ['A'], { connectors: [dsn] });
      const b = openTab(world, 'B', { connectors: [dsn] });
      for (let i = 0; i < k; i++) await Promise.resolve();
      await a.service.stop(); // the old worker of a reload lets go while B is still building its engine
      await b.service.ready;
      b.send({ kind: 'start' });
      await advance(15_000);
      expect(world.locks.holder(LEADER_LOCK), `k=${k}`).toBe('B');
      expect(b.calls('dsn'), `k=${k}`).toBeGreaterThan(0);
      await b.service.stop();
    }
  });

  it('timers armed by a promotion during the cache pass do not run before the pass ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let polls = 0;
    const slow: Connector = { id: 'snapi', intervalMs: 1000, async run(ctx) { if (ctx.http.cacheOnly) await gate; else polls++; } };
    const world = newWorld();
    const [a] = await open(world, ['A'], { connectors: [] });
    const b = openTab(world, 'B', { connectors: [slow] });
    await advance(100); // B is a follower, stuck in its cache pass
    await a.service.stop();
    await advance(5000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
    expect(polls).toBe(0);
    release();
    await advance(3000);
    expect(polls).toBeGreaterThan(0);
    await b.service.stop();
  });
});

describe('a leader that went silent', () => {
  const visible = (t: Tab, v = true) => t.send({ kind: 'visibility', visible: v });

  it('a visible follower takes the lock; the old leader demotes at once and does not poll again', async () => {
    const world = newWorld();
    const [a, b] = await open(world, ['A', 'B'], { connectors: [dsn, issRest] });
    sub(b, 'iss');
    visible(b);
    await advance(10_000);
    world.bus.muted.add('A'); // frozen: no beats, no answers, the lock stays
    await advance(40_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
    const pollsA = [a.calls('dsn'), a.calls('wheretheiss')];
    const pollsB = b.calls('dsn');
    world.bus.muted.delete('A'); // it wakes up
    await advance(60_000);
    expect([a.calls('dsn'), a.calls('wheretheiss')]).toEqual(pollsA);
    expect(b.calls('dsn')).toBeGreaterThan(pollsB + 8);
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
    // the demoted tab waits in line again and leads when B goes
    await b.service.stop();
    await advance(10_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('A');
    expect(a.calls('dsn')).toBeGreaterThan(pollsA[0]);
  });

  it('a hidden follower does not steal', async () => {
    const world = newWorld();
    const [, b] = await open(world, ['A', 'B'], { connectors: [dsn] });
    visible(b, false);
    world.bus.muted.add('A');
    await advance(120_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('A');
    expect(b.fetchMock).not.toHaveBeenCalled();
  });

  it('a leader that answers is not robbed', async () => {
    const world = newWorld();
    const [, b] = await open(world, ['A', 'B'], { connectors: [dsn] });
    visible(b);
    await advance(180_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('A');
    expect(b.fetchMock).not.toHaveBeenCalled();
  });

  it('a tab that just woke up gives the leader time to answer before it steals', async () => {
    const world = newWorld();
    const [, b] = await open(world, ['A', 'B'], { connectors: [dsn] });
    visible(b);
    await advance(2000);
    world.bus.muted.add('A');
    await advance(12_000);
    vi.setSystemTime(Date.now() + 300_000); // this worker was suspended for five minutes: timers did not run
    await advance(6000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('A');
    await advance(40_000); // and the leader stays silent
    expect(world.locks.holder(LEADER_LOCK)).toBe('B');
  });

  it('two visible followers do not steal from each other', async () => {
    const world = newWorld();
    const [a, b, c] = await open(world, ['A', 'B', 'C'], { connectors: [dsn] });
    visible(b); visible(c);
    world.bus.muted.add('A');
    const holders: (string | undefined)[] = [];
    for (let i = 0; i < 240; i++) { await advance(1000); const h = world.locks.holder(LEADER_LOCK); if (holders.at(-1) !== h) holders.push(h); }
    expect(holders.length).toBe(2); // A, then exactly one of B and C, for good
    const winner = holders[1] === 'B' ? b : c, loser = winner === b ? c : b;
    expect(loser.fetchMock).not.toHaveBeenCalled();
    expect(winner.calls('dsn')).toBeGreaterThan(20);
    void a;
  });
});

describe('a leader whose store writes fail', () => {
  it('tells the followers the data could not be shared and their health says it may be older', async () => {
    class Flaky extends MemoryKv {
      fail = false;
      override async put(...args: Parameters<MemoryKv['put']>): Promise<void> { if (this.fail) throw new DOMException('full', 'QuotaExceededError'); return super.put(...args); }
    }
    const kv = new Flaky();
    const world = newWorld(kv);
    const answer = () => new Response(readFileSync(new URL('../fixtures/celestrak-stations.json', import.meta.url), 'utf8'), { status: 200 });
    const [a, b] = await open(world, ['A', 'B'], { answer, connectors: [createCelestrak()] });
    kv.fail = true;
    await advance(90_000);
    expect(a.calls('celestrak')).toBeGreaterThan(0);
    const h = (await b.rpc('health')).connectors.find((c: any) => c.id === 'celestrak');
    expect(h.note).toMatch(/could not store this data/);
    expect(h.fromCache).toBe(true);
    expect(b.fetchMock).not.toHaveBeenCalled();
  });
});

describe('messages in the wrong shape', () => {
  it('parseWire rejects a message with a bad element anywhere', () => {
    const ok = { v: PROTOCOL, from: 'x' };
    expect(parseWire({ ...ok, t: 'snapshot', to: 'me', events: [null], health: [] }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'snapshot', to: 'me', events: [], health: [null] }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'health', health: [{ id: 'a' }] }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'event', ev: { type: 'iss.telemetry', points: [null] } }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'event', ev: { type: 'dsn', snapshot: { links: [null] } } }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'ran', ids: ['a', 3] }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'ran', ids: ['a'], ok: 'no' }, 'me')).toBeUndefined();
    expect(parseWire({ ...ok, t: 'ran', ids: ['a'], ok: false }, 'me')).toMatchObject({ ok: false });
    expect(parseWire({ ...ok, t: 'mp', status: null }, 'me')).toBeUndefined();
  });

  it('a bad message is dropped and the tab goes on', async () => {
    const world = newWorld();
    const [, b] = await open(world, ['A', 'B'], { connectors: [dsn] });
    const ch = world.bus.stranger(TABS_CHANNEL);
    ch.postMessage({ v: PROTOCOL, from: 'A', t: 'snapshot', to: 'B', events: [null], health: [null] });
    ch.postMessage({ v: PROTOCOL, from: 'A', t: 'event', ev: { type: 'iss.telemetry', points: [null] } });
    await advance(20_000);
    expect((await b.rpc('dsn')).links.length).toBeGreaterThan(0);
  });
});

describe('leadership edge cases', () => {
  it('stop() before the lock callback runs does not leave the lock held', async () => {
    let cb!: (lock: unknown) => unknown;
    const locks = { request: (_n: string, _o: unknown, f: (lock: unknown) => unknown) => new Promise((res) => { cb = (l) => Promise.resolve(f(l)).then(res); }) };
    const lead = new Leadership({
      tabId: 'T', locks: locks as never, channel: () => ({ postMessage() {}, close() {}, onmessage: null }), clock: systemClock,
      handlers: { onPromoted() {}, onPeerTopics() {}, onRan() {}, onEvent() {}, onHealth() {}, onSnapshot() {}, onMp() {}, onLeaderSilent() {}, onDemoted() {}, snapshot: () => ({ events: [], health: [] }) },
    });
    const started = lead.start();
    lead.stop();
    let settled = false;
    const granted = (cb({ name: 'x' }) as Promise<unknown>).then(() => { settled = true; });
    await granted;
    expect(settled).toBe(true); // the callback returned: the lock is released
    await started;
  });
});

describe('rehydrate passes', () => {
  it('run one at a time per connector, and announcements that arrive meanwhile cause exactly one more pass', async () => {
    const kv = new MemoryKv();
    let active = 0, maxActive = 0, runs = 0;
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    const conn: Connector = { id: 'snapi', intervalMs: 1000, async run() { active++; maxActive = Math.max(maxActive, active); runs++; await gate; active--; } };
    const ro = readOnlyKv(kv);
    const http = new Http(kv, { fetch: vi.fn<typeof fetch>(), limiter: new Limiter(kv, { limits: {} }) });
    const hydrate = { http: new Http(ro, { cacheOnly: true, fetch: vi.fn<typeof fetch>(), limiter: new Limiter(ro, { limits: {} }) }), store: ro };
    const sch = new Scheduler({ hub: new Hub(0), config: cfg(), store: kv, http, hydrate, follower: true }, [conn], 0);
    const first = sch.rehydrate(['snapi']);
    await advance(10);
    const more = [sch.rehydrate(['snapi']), sch.rehydrate(['snapi']), sch.rehydrate(['snapi'])];
    release();
    gate = Promise.resolve();
    await Promise.all([first, ...more]);
    expect(maxActive).toBe(1);
    expect(runs).toBe(2);
    sch.stop();
  });
});

describe('minor-planet cancel', () => {
  it("in a tab that did not start the download does not stop the other tab's download", async () => {
    const world = newWorld();
    const [, b] = await open(world, ['A', 'B'], {});
    world.bus.stranger(TABS_CHANNEL).postMessage({ v: PROTOCOL, from: 'A', t: 'mp', status: { state: 'downloading', phase: 'downloading' } });
    await advance(50);
    await b.rpc('minorPlanetsCancel');
    expect((await b.rpc('minorPlanetsStatus')).state).toBe('downloading'); // still A's download, as far as this tab can tell
    expect(world.bus.log.some((m) => m.from === 'B' && m.data.t === 'mp' && m.data.status.state !== 'downloading')).toBe(false);
  });
});

describe('a demoted tab stops its runs', () => {
  it('a run in flight when the lead is lost sees an aborted signal and its next cachedFetch sends nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: { aborted?: boolean; threw?: string } = {};
    const conn: Connector = {
      id: 'snapi', intervalMs: 60_000,
      async run(ctx) { await gate; seen.aborted = ctx.signal?.aborted; try { await ctx.cachedFetch('k', 'https://x.test/a', 1000, (t) => t); } catch (e) { seen.threw = (e as Error).message; } },
    };
    const kv = new MemoryKv();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('x'));
    const hub = new Hub(0);
    const sch = new Scheduler({ hub, config: cfg(), store: kv, http: new Http(kv, { fetch: fetchMock, limiter: new Limiter(kv, { limits: {} }) }) }, [conn], 0);
    await sch.start();
    await advance(10);
    sch.demote();
    release();
    await advance(10);
    expect(seen).toEqual({ aborted: true, threw: expect.stringMatching(/no longer polls/) });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hub.healthOf('snapi').status).not.toBe('error'); // not the connector's failure
    sch.stop();
  });
});

describe('a leader reports whether its own writes worked', () => {
  it('a failing write of another kind does not mark a run, a fresh-cache run after failures clears the mark', async () => {
    class Flaky extends MemoryKv {
      failKey = '';
      override async put(...args: Parameters<MemoryKv['put']>): Promise<void> { if (args[0].startsWith(this.failKey) && this.failKey) throw new DOMException('full', 'QuotaExceededError'); return super.put(...args); }
    }
    const kv = new Flaky();
    const world = newWorld(kv);
    const answer = () => new Response(readFileSync(new URL('../fixtures/celestrak-stations.json', import.meta.url), 'utf8'), { status: 200 });
    const [a, b] = await open(world, ['A', 'B'], { answer, connectors: [createCelestrak()] });
    kv.failKey = 'limit:'; // only the limiter's rows fail: the connector's own cache rows are written
    await advance(90_000);
    expect(a.calls('celestrak')).toBeGreaterThan(0);
    const note = async () => (await b.rpc('health')).connectors.find((c: any) => c.id === 'celestrak').note ?? '';
    expect(await note()).not.toMatch(/could not store/);
    kv.failKey = 'celestrak:'; // now its own cache rows fail
    await advance(3 * 3600_000 + 120_000); // past the TTL: it fetches again
    expect(await note()).toMatch(/could not store/);
    kv.failKey = '';
    await advance(3 * 3600_000 + 120_000);
    expect(await note()).not.toMatch(/could not store/);
  });
});

describe('stealing', () => {
  it('a tab that stopped does not steal, and a pending steal wish ends with stop()', async () => {
    const world = newWorld();
    const [, b] = await open(world, ['A', 'B'], { connectors: [dsn] });
    b.send({ kind: 'visibility', visible: true });
    world.bus.muted.add('A');
    await advance(22_000); // silent long enough: the offset timer is running
    await b.service.stop();
    await advance(30_000);
    expect(world.locks.holder(LEADER_LOCK)).toBe('A');
  });

  it('two visible followers: the offsets are finer than a tick and the second sees the first one lead', async () => {
    const world = newWorld();
    const [a, b, c] = await open(world, ['A', 'B', 'C'], { connectors: [dsn] });
    b.send({ kind: 'visibility', visible: true });
    c.send({ kind: 'visibility', visible: true });
    world.bus.muted.add('A');
    const takes: string[] = [];
    const orig = world.locks.view;
    void orig;
    let last: string | undefined = 'A';
    for (let i = 0; i < 90_000; i += 100) {
      await advance(100);
      const h = world.locks.holder(LEADER_LOCK);
      if (h !== last) { takes.push(h ?? '-'); last = h; }
    }
    expect(takes.length).toBe(1);
    const loser = takes[0] === 'B' ? c : b;
    expect(loser.fetchMock).not.toHaveBeenCalled();
    void a;
  });
});
