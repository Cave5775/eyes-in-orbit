import { FERMI_NORAD, HUBBLE_NORAD, SPACE_OBSERVATORY_META, XMM_NORAD, observatoryAttrs, type Omm, type StreamLink } from '@eio/core';
import { backoffKey, clearBackoff, isBackedOff, isBlockError, isConnectError, putGate, readBackoff, recordFailure, retryAfterMs, type Backoff } from '../backoff';
import type { NewEntity } from '../hub';
import { LimitedError, limitKey } from '../net/limiter';
import { resolveUpstream } from '../net/upstream';
import type { Connector, ConnectorContext } from '../scheduler';
import type { KvStore } from '../store';

/**
 * Fragmentation-event debris clouds. GROUP names verified against the CelesTrak index page
 * (https://celestrak.org/NORAD/elements/). `cosmos-1408-debris` is not listed there any more, so it is
 * deliberately absent: an unknown GROUP returns plain text and would fail on every retry.
 */
export const DEBRIS_GROUPS = ['cosmos-2251-debris', 'iridium-33-debris', 'fengyun-1c-debris'] as const;
export type DebrisGroup = (typeof DEBRIS_GROUPS)[number];
/**
 * Navigation (GNSS) constellations: GPS, GLONASS, Galileo and BeiDou, in medium Earth orbit (about 19,100 to 23,200 km
 * altitude, 12 to 14 h periods; BeiDou also has GEO and inclined-GEO members). GROUP names from CelesTrak's current data
 * page (https://celestrak.org/NORAD/elements/): `gps-ops` (there is no `gps` group), `glo-ops`, `galileo`, `beidou`.
 * CelesTrak also has one combined `gnss` group, not used because the four constellations are shown as separate chips.
 */
export const NAV_GROUPS = ['gps-ops', 'glo-ops', 'galileo', 'beidou'] as const;
export type NavGroup = (typeof NAV_GROUPS)[number];
/** Amateur-radio satellites (CelesTrak `amateur`, a small group of about 100 objects). Same colour as other satellites. */
export const AMATEUR_GROUP = 'amateur';
export type SatGroup = 'stations' | 'starlink' | 'active' | DebrisGroup | NavGroup | typeof AMATEUR_GROUP;

const isDebrisGroup = (g: SatGroup): g is DebrisGroup => (DEBRIS_GROUPS as readonly string[]).includes(g);
const isNavGroup = (g: SatGroup): g is NavGroup => (NAV_GROUPS as readonly string[]).includes(g);

/**
 * Dedupe priority: a NORAD id seen in several groups keeps the most specific one (debris clouds, then navigation and
 * amateur, beat `active`; the catch-all `active` is last).
 */
const GROUP_PRIORITY: SatGroup[] = ['stations', 'starlink', ...DEBRIS_GROUPS, ...NAV_GROUPS, AMATEUR_GROUP, 'active'];
/**
 * The downloads, `active` first. Only groups that do not overlap: `active` holds every working satellite, so Starlink, the stations, the
 * navigation constellations and the amateur satellites are labelled from its rows (`labelOf`) and not downloaded again. CelesTrak asks for
 * exactly that (https://celestrak.org/NORAD/documentation/gp-data-formats.php: Starlink is a subset of Active, do not fetch every group).
 * The debris clouds are not working satellites, so `active` does not hold them.
 */
export const FETCH_ORDER: SatGroup[] = ['active', ...DEBRIS_GROUPS];
/** Groups earlier versions downloaded: their cached rows stand in while `active` was never downloaded, and are deleted once it was. */
const RETIRED_GROUPS: SatGroup[] = ['stations', 'starlink', ...NAV_GROUPS, AMATEUR_GROUP];
/** `active` is about 7 MB and everything depends on it: longer than the relay lets a caller wait (30 s), so its answer always arrives. */
const DOWNLOAD_TIMEOUT_MS = 40_000;
const TTL_MS = 3 * 3600_000;
const ISS_NORAD = 25544;
const STATION_NAME = /^(ISS|CSS)\b|^(POISK|NAUKA|ZARYA|ZVEZDA|TIANGONG|TIANHE|WENTIAN|MENGTIAN)\b/i;
const STARLINK_NAME = /^STARLINK\b/i;
/** Crew and cargo ships that visit the ISS and Tiangong (CelesTrak lists them under `stations`). */
const VISITING_SHIP_NAME = /^(SOYUZ-MS|PROGRESS-MS|CREW DRAGON|DRAGON CRS|CYGNUS|HTV-X|SHENZHOU|SZ-|TIANZHOU)/i;
/** The names CelesTrak gives the members of its navigation groups: `GPS BIIF-1 (PRN 25)`, `COSMOS 2456 (730)`, `COSMOS 2501 (702K)`, `GSAT0201 (GALILEO 5)`, `BEIDOU-3 M1 (C19)`. */
const NAV_NAMES: readonly [NavGroup, RegExp][] = [
  ['gps-ops', /^GPS B/i],
  ['glo-ops', /^COSMOS \d+ \(7\d\dK?\)/i],
  ['galileo', /^GSAT0\d{3}\b/i],
  ['beidou', /^BEIDOU-\d/i],
];
/** NORAD ids of CelesTrak's `amateur` group (without the ISS), which no name pattern gives: a snapshot of 2026-11, new members have to be added by hand. */
const AMATEUR_NORADS: ReadonlySet<number> = new Set([
  7530, 14129, 14781, 20442, 22825, 22826, 23439, 24278, 25397, 26931, 27607, 27844, 27848, 27939, 28895, 32785,
  32791, 32953, 33499, 35932, 35933, 35935, 36122, 37224, 37839, 37841, 39090, 39417, 39430, 39440, 39444, 39446,
  40012, 40021, 40025, 40908, 40967, 41847, 43017, 43678, 43700, 43770, 43786, 43803, 43880, 44881, 44909, 46495,
  50466, 53109, 57172, 57178, 57180, 57182, 57184, 57187, 57189, 57191, 57203, 57217, 59112, 60209, 60237, 60240,
  61746, 61753, 61754, 61762, 61764, 61772, 61779, 61781, 61784, 61785, 62391, 62394, 63213, 63214, 63215, 63217,
  63218, 63219, 63235, 63237, 63238, 63239, 64878, 64879, 64880, 64881, 64890, 64891, 64892, 64893, 64894, 67683,
  69920, 69935,
]);

/** The specific group of a row of `active`, from its name (or id, for `amateur`); `active` when it has none. */
export function labelOf(omm: Omm): SatGroup {
  const name = omm.OBJECT_NAME;
  if (STARLINK_NAME.test(name)) return 'starlink';
  if (satKind(omm) === 'station' || VISITING_SHIP_NAME.test(name)) return 'stations';
  return NAV_NAMES.find(([, re]) => re.test(name))?.[0] ?? (AMATEUR_NORADS.has(omm.NORAD_CAT_ID) ? AMATEUR_GROUP : 'active');
}

export const ISS_STREAMS: StreamLink[] = [
  { title: 'NASA Live: Official Stream of NASA TV', url: 'https://www.youtube.com/watch?v=21X5lGlDOfg', kind: 'youtube', live: true },
  { title: 'Sen 4K Earth views from the ISS (third party)', url: 'https://www.youtube.com/watch?v=fO9e9jnhYK8', kind: 'youtube', live: true },
  { title: 'NASA Live', url: 'https://www.nasa.gov/nasalive', kind: 'nasa-tv' },
];

/** Keep only the fields SGP4 needs (the cache holds ~25k rows). */
export function parseOmmJson(text: string): Omm[] {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error(`CelesTrak did not return a JSON array: ${text.slice(0, 120)}`);
  return rows.map((r): Omm => ({
    OBJECT_NAME: String(r.OBJECT_NAME),
    OBJECT_ID: r.OBJECT_ID,
    EPOCH: String(r.EPOCH),
    MEAN_MOTION: Number(r.MEAN_MOTION),
    ECCENTRICITY: Number(r.ECCENTRICITY),
    INCLINATION: Number(r.INCLINATION),
    RA_OF_ASC_NODE: Number(r.RA_OF_ASC_NODE),
    ARG_OF_PERICENTER: Number(r.ARG_OF_PERICENTER),
    MEAN_ANOMALY: Number(r.MEAN_ANOMALY),
    EPHEMERIS_TYPE: Number(r.EPHEMERIS_TYPE ?? 0),
    CLASSIFICATION_TYPE: r.CLASSIFICATION_TYPE ?? 'U',
    NORAD_CAT_ID: Number(r.NORAD_CAT_ID),
    ELEMENT_SET_NO: Number(r.ELEMENT_SET_NO ?? 0),
    REV_AT_EPOCH: Number(r.REV_AT_EPOCH ?? 0),
    BSTAR: Number(r.BSTAR),
    MEAN_MOTION_DOT: Number(r.MEAN_MOTION_DOT),
    MEAN_MOTION_DDOT: Number(r.MEAN_MOTION_DDOT),
  })).filter((o) => Number.isFinite(o.NORAD_CAT_ID) && Number.isFinite(o.MEAN_MOTION) && Number.isFinite(o.BSTAR));
}

export function satKind(omm: Omm): 'station' | 'debris' | 'satellite' {
  if (omm.NORAD_CAT_ID === ISS_NORAD || STATION_NAME.test(omm.OBJECT_NAME)) return 'station';
  if (/\bDEB\b|\bR\/B\b/.test(omm.OBJECT_NAME)) return 'debris';
  return 'satellite';
}

export function satelliteEntity(omm: Omm, sourceGroup: SatGroup): NewEntity {
  const group: SatGroup = sourceGroup === 'active' ? labelOf(omm) : sourceGroup;
  const sk = satKind(omm);
  // everything in a fragmentation-event group is debris for display, even the defunct parent (no ' DEB' in its name)
  const kind = sk === 'satellite' && isDebrisGroup(group) ? 'debris' : sk;
  const norad = omm.NORAD_CAT_ID;
  const aliases: Record<string, string> = { norad: String(norad) };
  if (omm.OBJECT_ID) aliases.cospar = omm.OBJECT_ID;
  const rec: NewEntity = {
    id: `sat-${norad}`,
    name: omm.OBJECT_NAME,
    kind,
    bodyId: 'EARTH',
    aliases,
    group,
    provider: { type: 'sgp4', omm },
    render: {
      colorKey: kind === 'station' ? 'station' : kind === 'debris' ? 'debris' : group === 'starlink' ? 'starlink' : isNavGroup(group) ? 'navigation' : 'satellite',
    },
  };
  if (norad === ISS_NORAD) {
    aliases.common = 'ISS';
    rec.render = { colorKey: 'station', footprint: true, orbitLine: true, trailSeconds: 5400, label: true, model: 'iss' };
    rec.links = { streams: ISS_STREAMS, newsQuery: 'International Space Station' };
  }
  if (norad === HUBBLE_NORAD) {
    // Hubble: an optical/UV/near-infrared observatory (CelesTrak `active` group, NORAD 20580 = 1990-037B)
    rec.attrs = observatoryAttrs(SPACE_OBSERVATORY_META.hubble);
    rec.links = { newsQuery: 'Hubble Space Telescope' };
  }
  // XMM-Newton (1999-066A, NORAD 25989) and Fermi (2008-029A, NORAD 33053): both in the `active` group
  if (norad === XMM_NORAD) {
    rec.attrs = observatoryAttrs(SPACE_OBSERVATORY_META.xmm);
    rec.links = { newsQuery: 'XMM-Newton' };
  }
  if (norad === FERMI_NORAD) {
    rec.attrs = observatoryAttrs(SPACE_OBSERVATORY_META.fermi);
    rec.links = { newsQuery: 'Fermi Gamma-ray Space Telescope' };
  }
  return rec;
}

/** Merge fetched groups, deduping by NORAD id (stations > starlink > debris clouds > navigation > amateur > active). */
export function normalizeCelestrak(groups: Partial<Record<SatGroup, Omm[]>>): NewEntity[] {
  const byNorad = new Map<number, NewEntity>();
  for (const group of GROUP_PRIORITY) {
    for (const omm of groups[group] ?? []) {
      if (!byNorad.has(omm.NORAD_CAT_ID)) byNorad.set(omm.NORAD_CAT_ID, satelliteEntity(omm, group));
    }
  }
  return [...byNorad.values()];
}

/** Key prefix of the per-group cache rows (`celestrak:<group>`); the startup prune keeps rows under it at any age. */
export const CELESTRAK_CACHE_PREFIX = 'celestrak:';

/**
 * Everything that does not touch the network: the last good download of a group, an IndexedDB cache row of any age (the
 * startup prune skips `celestrak:*`), served whenever CelesTrak cannot be reached.
 */
async function localGroup(ctx: ConnectorContext, group: SatGroup): Promise<Omm[] | undefined> {
  return (await ctx.store.get<Omm[]>(`${CELESTRAK_CACHE_PREFIX}${group}`))?.value;
}

/**
 * The group download URL. There is no conditional request: `If-Modified-Since` is not a CORS-safelisted header, so it would add a
 * preflight to every download and CelesTrak's CORS support is unverified. A group is downloaded at most once per 3 h by its cache TTL
 * and the limiter keeps to CelesTrak's policy; the trade is a full body where the server would have answered 304.
 */
export const celestrakUrl = (group: SatGroup): string => `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=json`;

/**
 * A failure the browser hides: a bare `TypeError` ("Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource")
 * with no status. It may be a CDN block without CORS headers, but also a captive portal, an ad blocker or a lost network, so it earns only
 * a short gate (`OPAQUE_GATE_MS`, no escalation), never the 30 min to 12 h schedule of a failure that was read.
 */
export const isOpaqueFailure = (message: string): boolean => /^(TypeError: )?(Failed to fetch|Load failed|NetworkError when attempting to fetch resource.?)$/i.test(message.trim());
export const OPAQUE_GATE_MS = 5 * 60_000;

/**
 * The relay's 409: CelesTrak already sent this group to the relay's network in the current update cycle (one download per group and 2 h
 * update). Not a block: only this group waits, without escalation, and the run goes on with the others.
 */
export const isRepeatDownload = (message: string): boolean => /\bHTTP 409\b/.test(message);
const REPEAT_GATE_MS = 3600_000;
const SLOW_GATE_MS = 60_000;
const REPEAT_NOTE = 'CelesTrak already sent this group to this network, newer data is due within 2 h';

/** The kind of upstream (direct or relay) the stored per-group gates were earned under. */
const UPSTREAM_KEY = 'celestrak-upstream';
/** Part of the stored route. Raise it when the meaning of a failure changes: the gates and the block of the old rules are then dropped once. */
const GATE_RULES = 3;

/** Drop every per-group gate (`backoff:celestrak:<group>`): the upstream changed, so an earlier failure says nothing about the new route. */
export async function clearCelestrakBackoffs(store: KvStore): Promise<void> {
  for (const g of FETCH_ORDER) await clearBackoff(store, `${CELESTRAK_CACHE_PREFIX}${g}`);
}

/** Count a failed group: a hidden failure gets the short gate, anything else the normal backoff. Returns the new gate. */
async function failGroup(store: KvStore, source: string, err: unknown): Promise<Backoff> {
  const message = err instanceof Error ? err.message : String(err);
  if (isRepeatDownload(message)) {
    const gate: Backoff = { failures: 1, notBefore: Date.now() + (retryAfterMs(message) || REPEAT_GATE_MS), message: REPEAT_NOTE };
    await putGate(store, source, gate, 2 * 3600_000);
    return gate;
  }
  if (/\bHTTP 503\b.*upstream is slow/.test(message)) {
    // the relay's download goes on and fills its cache: ask again soon
    const gate: Backoff = { failures: 1, notBefore: Date.now() + SLOW_GATE_MS, message };
    await putGate(store, source, gate, 2 * 3600_000);
    return gate;
  }
  if (!isOpaqueFailure(message)) return recordFailure(store, source, err);
  const gate: Backoff = { failures: 1, notBefore: Date.now() + OPAQUE_GATE_MS, message };
  await putGate(store, source, gate, 2 * 3600_000);
  return gate;
}

const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16) + 'Z';

/**
 * The spacing between downloads (2 s), the 15 requests per hour and the 24 h stop after repeated failures are the request
 * limiter's job (`net/limits.ts`, source `celestrak`); a group is downloaded at most once per 3 h by its cache TTL.
 */
export function createCelestrak(): Connector {
  return {
    id: 'celestrak',
    intervalMs: TTL_MS,
    startDelayMs: 500,
    async run(ctx) {
      const groups: Partial<Record<SatGroup, Omm[]>> = {};
      const failures: string[] = [];
      const degraded: string[] = [];
      const skipped: string[] = [];
      let retryAt = Infinity;
      /** set by the first block or connect error (or a stored connect-error gate): the rest of the run stays off the network */
      let halt: string | undefined;
      // a gate earned on the other route (direct <-> relay) does not apply to this one
      const kind = `${resolveUpstream('celestrak').kind}/${GATE_RULES}`;
      const was = (await ctx.store.get<string>(UPSTREAM_KEY))?.value;
      if (was !== kind) {
        if (was !== undefined) await clearCelestrakBackoffs(ctx.store);
        // stored under older rules: a 3 h or 24 h block may come from a mere repeat download, an unreachable host or a group no longer asked for
        if (was !== undefined && was.split('/')[1] !== String(GATE_RULES)) await ctx.store.delete(limitKey('celestrak'));
        await ctx.store.put(UPSTREAM_KEY, kind, 10 * 365 * 86_400_000).catch(() => undefined); // a full store must not stop the run
      }
      for (const group of FETCH_ORDER) {
        const source = `${CELESTRAK_CACHE_PREFIX}${group}`;
        if (halt) {
          // one shared gate: no request, no failure counted for this group, one line in total
          const local = await localGroup(ctx, group);
          if (local) groups[group] = local;
          skipped.push(`${group} (${local ? 'cache' : 'no data'})`);
          continue;
        }
        const gate = await readBackoff(ctx.store, source);
        const give = (local: Omm[] | undefined, why: string): void => {
          if (local) {
            groups[group] = local;
            degraded.push(`${group}: ${why}, using cache`);
          } else failures.push(`${group}: ${why}`);
        };
        if (isBackedOff(gate)) {
          // CelesTrak 403s clients that re-download; stay off the network until the stored retry time, even across restarts
          retryAt = Math.min(retryAt, gate.notBefore);
          give(await localGroup(ctx, group), `waiting until ${hhmm(gate.notBefore)} (${gate.message ?? 'earlier failure'})`);
          // an unreachable host stays unreachable for the other groups too; a 403 on one group says nothing about them
          if (gate.message && isConnectError(gate.message)) halt = `${group} is waiting for its retry time`;
          continue;
        }
        try {
          const res = await ctx.cachedFetch(source, celestrakUrl(group), TTL_MS, parseOmmJson, undefined, { source: 'celestrak', mode: 'poll', timeoutMs: DOWNLOAD_TIMEOUT_MS });
          groups[group] = res.value;
          if (res.limitedUntil !== undefined) {
            // the request limiter refused the download (cap or block): not a failure of the source, so no backoff gate; the rest of the run stays off the network
            retryAt = Math.min(retryAt, res.limitedUntil);
            const local = await localGroup(ctx, group);
            if (local) groups[group] = local;
            degraded.push(`${group}: ${res.error ?? 'rate limited'}, using cache`);
            halt = `${group} is rate limited`;
          } else if (res.stale) {
            // cachedFetch fell back to an old entry because the download failed
            const next = await failGroup(ctx.store, source, res.error ?? 'download failed');
            retryAt = Math.min(retryAt, next.notBefore);
            const local = await localGroup(ctx, group);
            if (local) groups[group] = local;
            degraded.push(`${group}: ${isRepeatDownload(res.error ?? '') ? next.message : res.error ?? 'download failed'}, using cache`);
            if (isBlockError(res.error ?? '') || isOpaqueFailure(res.error ?? '')) halt = `${group} failed`;
          } else await clearBackoff(ctx.store, source);
        } catch (err) {
          if (err instanceof LimitedError) {
            retryAt = Math.min(retryAt, err.retryAt);
            give(await localGroup(ctx, group), err.message);
            halt = `${group} is rate limited`;
            continue;
          }
          const next = await failGroup(ctx.store, source, err);
          retryAt = Math.min(retryAt, next.notBefore);
          give(await localGroup(ctx, group), isRepeatDownload((err as Error).message ?? '') ? next.message! : (err as Error).message);
          if (isBlockError((err as Error).message ?? '') || isOpaqueFailure((err as Error).message ?? '')) halt = `${group} failed`;
        }
      }
      for (const g of RETIRED_GROUPS) {
        if (groups.active) await ctx.store.delete(`${CELESTRAK_CACHE_PREFIX}${g}`).catch(() => undefined);
        else {
          const local = await localGroup(ctx, g);
          if (local) groups[g] = local;
        }
      }
      const skippedNote = skipped.length ? `skipped ${skipped.length} group${skipped.length === 1 ? '' : 's'} (${halt}): ${skipped.join(', ')}` : '';
      if (!Object.keys(groups).length) throw new Error([...failures, skippedNote].filter(Boolean).join('; '));
      const changed = ctx.hub.upsert(...normalizeCelestrak(groups));
      const problems = [...failures, ...degraded, ...(skippedNote ? [skippedNote] : [])];
      ctx.log(`${ctx.hub.graph.size} entities, ${changed} changed${problems.length ? `; ${problems.join('; ')}` : ''}`);
      if (problems.length) {
        ctx.health.note = `partial: ${problems.join('; ')}`;
        ctx.softFail(problems[0], Math.max(retryAt - Date.now(), 60_000));
      }
    },
  };
}

export const celestrak: Connector = createCelestrak();
