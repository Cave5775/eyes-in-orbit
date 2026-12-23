// The relay's 409: its server has not collected an answer yet. For every source it serves that way the engine asks again when the relay says and never
// sets one of the long blocks that a refusal or an outage sets.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchiveImagesService } from '../../src/engine/archive';
import { NOT_COLLECTED_NOTE, readBackoff } from '../../src/engine/backoff';
import { engineConfig } from '../../src/engine/config';
import { activeTargets } from '../../src/engine/connectors/dsn-targets';
import { NOT_COLLECTED_STOP, horizons } from '../../src/engine/connectors/horizons';
import { horizonsBodies } from '../../src/engine/connectors/horizons-bodies';
import { surfaceSites } from '../../src/engine/connectors/surface-sites';
import { Http } from '../../src/engine/http';
import { Hub } from '../../src/engine/hub';
import { Limiter } from '../../src/engine/net/limiter';
import { LIMITS } from '../../src/engine/net/limits';
import { defaultUpstreams, setUpstreams } from '../../src/engine/net/upstream';
import { Scheduler, type Connector } from '../../src/engine/scheduler';
import { MemoryKv } from '../../src/engine/store';

const fx = (name: string): string => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const MIN = 60_000;
const T0 = Date.parse('2026-11-01T10:00:00Z');
const notYet = (retryAfter: number) => new Response('{"error":"not collected yet"}', { status: 409, headers: { 'retry-after': String(retryAfter) } });

beforeEach(() => {
  setUpstreams(defaultUpstreams());
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(answer: (url: string) => Response, connectors: Connector[] = []) {
  const hub = new Hub(0);
  const store = new MemoryKv();
  const limiter = new Limiter(store, { limits: LIMITS });
  const calls: number[] = [];
  const http = new Http(store, { limiter, fetch: async (u) => (calls.push(Date.now() - T0), answer(decodeURIComponent(String(u)))) });
  const scheduler = new Scheduler({ hub, config: engineConfig(), store, http }, connectors, 0);
  return { hub, store, limiter, calls, http, scheduler };
}

describe('a table the server has not collected yet', () => {
  it.each([['horizons', horizons], ['horizons-bodies', horizonsBodies]] as const)('%s: a run stops after five in a row, no block, and all tables arrive once they are there', async (id, connector) => {
    let filled = false;
    const { limiter, calls, scheduler, hub } = setup(() => (filled ? new Response(fx('horizons-vectors.json')) : notYet(300)), [connector]);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(NOT_COLLECTED_STOP);
    expect((await limiter.state('horizons')).blockedUntil).toBeUndefined();
    expect(hub.healthOf(id).lastError).toContain(NOT_COLLECTED_NOTE);
    filled = true;
    await vi.advanceTimersByTimeAsync(30 * MIN);
    scheduler.stop();
    expect(hub.healthOf(id)).toMatchObject({ status: 'ok' });
    if (id === 'horizons') expect(calls.length).toBe(NOT_COLLECTED_STOP + activeTargets().length);
    expect(await limiter.status('horizons')).toMatchObject({ cap: 120 });
  });

  it('one missing table: the others load, that one is asked again after the wait and no failure is counted', async () => {
    const { calls, scheduler, store, hub } = setup((u) => (u.includes('COMMAND=%27-61%27') ? notYet(1200) : new Response(fx('horizons-vectors.json'))), [horizons]);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3 * MIN);
    const first = calls.length;
    expect(first).toBe(activeTargets().length);
    expect(await readBackoff(store, 'horizons:JNO')).toMatchObject({ failures: 0, message: NOT_COLLECTED_NOTE });
    expect(hub.healthOf('horizons').status).toBe('ok');
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(calls).toHaveLength(first);
    await vi.advanceTimersByTimeAsync(15 * MIN);
    scheduler.stop();
    expect(calls).toHaveLength(first + 1);
  });
});

describe('the other sources', () => {
  it('rover waypoints: asked again when the relay says, not after the 30 min to 12 h of a failure', async () => {
    let filled = false;
    const { limiter, calls, scheduler, hub } = setup((u) => (!filled ? notYet(600) : new Response(fx(u.includes('/M20/') ? 'mmgis-m20-waypoints.json' : 'mmgis-msl-waypoints.json'))), [surfaceSites]);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(calls).toHaveLength(2);
    expect((await limiter.state('mmgis')).blockedUntil).toBeUndefined();
    filled = true;
    await vi.advanceTimersByTimeAsync(11 * MIN);
    scheduler.stop();
    expect(calls).toHaveLength(4);
    expect(hub.healthOf('surface-sites').status).toBe('ok');
  });

  it('archive images: the answer says when to try again, and another body is not held back', async () => {
    const { http, store, calls } = setup((u) => (u.includes('SATURN') ? notYet(120) : new Response(fx('mast-caom-hst-jupiter.json'))));
    const svc = new ArchiveImagesService({ store, http });
    const hubble = { id: 'sat-20580', name: 'HST', aliases: { norad: '20580' } };
    expect(await svc.get(hubble, 'SATURN')).toMatchObject({ status: 'error', reason: NOT_COLLECTED_NOTE, limitedUntil: T0 + 120_000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect((await svc.get(hubble, 'JUPITER')).status).toBe('ok');
    expect(calls).toHaveLength(2);
  });
});
