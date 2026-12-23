import { streamToFrameAxes, type Sample } from '@eio/core';
import { NOT_COLLECTED_NOTE, isBackedOff, isNotCollected, readBackoff, recordFailure } from '../backoff';
import { LimitedError } from '../net/limiter';
import type { Connector } from '../scheduler';
import { DEFAULT_HORIZONS, activeTargets, horizonsSpecOf, probeEntity, probeId, type HorizonsSpec } from './dsn-targets';

const API = 'https://ssd.jpl.nasa.gov/api/horizons.api';
const TTL_MS = 23 * 3600_000;
const REFRESH_MS = 12 * 3600_000;

const DAY_MS = 86_400_000;
const JD_UNIX_EPOCH = 2440587.5;
/** Horizons tags rows in TDB; TDB - UTC is TAI-UTC (37 s) + 32.184 s */
const TDB_MINUS_UTC_MS = 69_184;

/**
 * Default data window around the fetch time, in days (`DEFAULT_HORIZONS`). The top bar's time fields reach days
 * away from now, so the window is wider than the default view needs: 481 rows per target at 30 min steps, still a
 * small payload. A target may override centre, frame, body, step and window in `dsn-targets.ts` (LRO: Moon centre,
 * 5 min steps, -1 d .. +3 d = 1153 rows; Horizons allows ~90 000 rows per request, the 1.5 s spacing below applies
 * to every request).
 */
export const HORIZONS_PAST_DAYS = DEFAULT_HORIZONS.pastDays;
export const HORIZONS_FUTURE_DAYS = DEFAULT_HORIZONS.futureDays;
/** Part of the cache key (together with target, centre, step and window): bump on any change of what is requested or how it is read. */
const CACHE_VERSION = 'v2';
// (the cache holds the parsed ICRF vectors; the axes of the frame are applied after the read, see `streamToFrameAxes`)

/** Cache key of one target's ephemeris: includes centre, step and window so a changed request never reuses older data. */
export function horizonsCacheKey(horizonsId: string, spec: HorizonsSpec = DEFAULT_HORIZONS): string {
  return `horizons:${CACHE_VERSION}:${horizonsId}:${spec.center}:${spec.stepMin}m:-${spec.pastDays}d+${spec.futureDays}d`;
}

/**
 * The request window of a table, `[START_TIME, STOP_TIME]` in ms: from the start of the UTC day minus `pastMs` to the start of the NEXT UTC day plus `futureMs`. Rounded to the day, not the hour, so every visitor of that day sends a byte-identical
 * URL and a cache in front of the relay can answer all of them (the relay itself keeps one table per target, whatever the day). Coverage of `[now - pastMs, now + futureMs]` holds at any time of
 * the day: the start is at most `pastMs` before now and the stop is at least `futureMs` after now. The price is up to one day of extra rows.
 */
export function horizonsWindow(nowMs: number, pastMs: number, futureMs: number): [number, number] {
  const day = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return [day - pastMs, day + DAY_MS + futureMs];
}

/** `YYYY-MM-DD HH:MM` (UTC), the time format of START_TIME and STOP_TIME */
export const horizonsTime = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/**
 * Horizons API query: ICRF vectors (km, km/s) relative to `spec.center`, CSV, `spec.stepMin` steps over
 * the UTC-day-rounded window around now (`horizonsWindow`). Without a spec: geocentric, 30 min steps, -3 d .. +7 d.
 */
export function horizonsUrl(horizonsId: string, nowMs: number, spec: HorizonsSpec = DEFAULT_HORIZONS): string {
  const [start, stop] = horizonsWindow(nowMs, spec.pastDays * DAY_MS, spec.futureDays * DAY_MS);
  const q = new URLSearchParams({
    format: 'json',
    COMMAND: `'${horizonsId}'`,
    OBJ_DATA: 'NO',
    MAKE_EPHEM: 'YES',
    EPHEM_TYPE: 'VECTORS',
    CENTER: `'${spec.center}'`,
    REF_PLANE: 'FRAME',
    START_TIME: `'${horizonsTime(start)}'`,
    STOP_TIME: `'${horizonsTime(stop)}'`,
    STEP_SIZE: `'${spec.stepMin} m'`,
    VEC_TABLE: '2',
    CSV_FORMAT: 'YES',
    OUT_UNITS: 'KM-S',
  });
  return `${API}?${q}`;
}

/**
 * Parse a Horizons JSON response whose `result` text holds a CSV table between $$SOE and $$EOE:
 * `JDTDB, Calendar Date (TDB), X, Y, Z, VX, VY, VZ,`. Returns `[tMs, x, y, z, vx, vy, vz]` samples.
 */
export function parseHorizonsVectors(text: string): Sample[] {
  const result: string = JSON.parse(text).result ?? '';
  const start = result.indexOf('$$SOE'), end = result.indexOf('$$EOE');
  if (start < 0 || end < 0) throw new Error(`no ephemeris in Horizons response: ${result.trim().slice(0, 200)}`);
  const samples = result.slice(start + 5, end).split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const c = line.split(',').map((x) => x.trim());
    const t = Math.round((Number(c[0]) - JD_UNIX_EPOCH) * DAY_MS - TDB_MINUS_UTC_MS);
    return [t, ...c.slice(2, 8).map(Number)];
  });
  if (samples.length < 2 || samples.some((s) => s.some((x) => !Number.isFinite(x)))) throw new Error('malformed Horizons vector table');
  return samples;
}

/** After this many targets in a row that the server has not collected yet, the rest is not asked in this run: it is filling its store. */
export const NOT_COLLECTED_STOP = 5;
/** A window at least this long (days ahead) is as good after a week as on the first day, and the server collects it weekly: a copy is kept for its whole TTL, however old. */
export const LONG_WINDOW_DAYS = 30;

/** One request at a time, 1.5 s apart, at most 60 per hour and a 15 min stop after HTTP 503: the limiter (`net/limits.ts`, source `horizons`); the upstream table sends Horizons through the relay (no CORS headers). */
export const horizons: Connector = {
  id: 'horizons',
  intervalMs: REFRESH_MS,
  startDelayMs: 4000,
  async run(ctx) {
    const failed: string[] = [];
    let cached = 0, n = 0, waiting = 0, retryAt = Infinity;
    let limited: LimitedError | undefined;
    for (const [code, target] of activeTargets()) {
      const spec = horizonsSpecOf(target);
      const source = `horizons:${code}`;
      const show = (samples: Sample[]): void => {
        const prev = ctx.hub.graph.get(probeId(code)) ?? probeEntity(code);
        ctx.hub.upsert({ ...prev, bodyId: spec.bodyId, provider: { type: 'sampled', frame: spec.frame, samples: streamToFrameAxes(spec.frame, samples) } });
        n++;
      };
      // only a table the server has not collected yet closes this gate
      const wait = async (message: string): Promise<void> => {
        retryAt = Math.min(retryAt, (await recordFailure(ctx.store, source, message)).notBefore);
        waiting++;
      };
      const gate = await readBackoff(ctx.store, source);
      if (isBackedOff(gate) || waiting >= NOT_COLLECTED_STOP) {
        const row = await ctx.store.get<Sample[]>(horizonsCacheKey(target.horizons, spec));
        if (row) {
          show(row.value);
          cached++;
        }
        if (isBackedOff(gate)) retryAt = Math.min(retryAt, gate.notBefore);
        failed.push(`${code}: ${NOT_COLLECTED_NOTE}`);
        continue;
      }
      try {
        const res = await ctx.cachedFetch(horizonsCacheKey(target.horizons, spec), horizonsUrl(target.horizons, Date.now(), spec), TTL_MS, parseHorizonsVectors, undefined, { source: 'horizons', mode: 'poll', ttlFromArrival: spec.futureDays >= LONG_WINDOW_DAYS });
        show(res.value);
        if (res.fromCache) cached++;
        if (res.stale && isNotCollected(res.error ?? '')) await wait(res.error!);
        else if (!res.fromCache) waiting = 0;
      } catch (err) {
        if (isNotCollected((err as Error).message)) {
          await wait((err as Error).message);
          failed.push(`${code}: ${NOT_COLLECTED_NOTE}`);
          continue;
        }
        failed.push(`${code}: ${(err as Error).message.slice(0, 100)}`);
        if (err instanceof LimitedError) {
          // the limiter refused (cap, block): the other targets would be refused too
          limited = err;
          break;
        }
      }
    }
    if (!n && limited) throw limited;
    if (!n) throw new Error(`no ephemerides: ${failed[0]}`);
    ctx.log(`${n} ephemerides (${cached} cached)${failed.length ? `, failed: ${failed.join('; ')}` : ''}`);
    if (failed.length) {
      ctx.health.note = `${failed.length} targets failed: ${failed.join('; ')}`;
      ctx.softFail(failed[0], Math.min(Math.max(retryAt - Date.now(), 5 * 60_000), 60 * 60_000));
    }
  },
};
