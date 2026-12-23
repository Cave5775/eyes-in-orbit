// When the server itself asks the shared sources, and what it makes of their answers. The collector (collector.ts) is the only caller of these hosts and
// follows this table; no request of a visitor can change it. Runtime-neutral: the handler reads the keys and intervals from here too.
//
// What is a published term and what is our own choice is marked at each source; docs/reference.md ("Standard: where data is fetched") has the same table.
import { CELESTRAK_GROUPS, HORIZONS_TARGETS, MAST_TARGETS } from './shapes-data';
import { MAST_COLLECTIONS, MMGIS_FILES, celestrakKey, celestrakUpstream, horizonsKey, horizonsUpstream, mastKey, mastUpstream, mmgisKey, mmgisUpstream } from './shapes';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

export type SourceId = 'celestrak' | 'horizons' | 'mmgis' | 'mast';

/**
 * What one answer means for the schedule:
 *  - `ok`: stored, asked again after the job's interval
 *  - `unchanged`: the source has nothing newer than what it already sent us; the job waits a full interval
 *  - `refused`: the source works but has no answer for this one target; the job waits a full interval
 *  - `failed`: the whole source is left alone (`holdsMs`)
 */
export type Verdict = 'ok' | 'unchanged' | 'refused' | 'failed';

export interface Job {
  key: string;
  /** the request to send at `nowMs`, from the server's own tables */
  url(nowMs: number): string;
  /** the earliest time of the next request after one that ended at `endMs` */
  nextAt(endMs: number): number;
  /** an answer older than this is of no use any more (a table whose window has passed); absent: useful at any age */
  usefulMs?: number;
}

export interface SourcePlan {
  id: SourceId;
  label: string;
  /** between the end of a request and the start of the next */
  spacingMs: number;
  /** requests in any 24 h, counted when they are sent, whatever comes back */
  capPerDay: number;
  /** how long the source is left alone after the first, second, ... failure in a row (the last one repeats); a longer Retry-After wins */
  holdsMs: readonly number[];
  /** the largest answer accepted, well above what is expected */
  maxBytes: number;
  judge(status: number, body: Uint8Array): Verdict;
  /** in the order of the first fill */
  jobs: readonly Job[];
}

const MB = 1024 * 1024;
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
function jsonOf(b: Uint8Array): any {
  try {
    return JSON.parse(text(b));
  } catch {
    return undefined;
  }
}
const every = (ms: number) => (endMs: number): number => endMs + ms;

/**
 * CelesTrak. Published (https://celestrak.org/usage-policy.php and .../documentation/gp-data-formats.php): GP data is updated about every 2 h and each group
 * may be downloaded once per update and address; on any answer other than 200 stop instead of repeating; many errors (more than 50 in 2 h) put the
 * address behind the firewall, which looks like a timeout. Reported, not confirmed by us: a daily volume of 100 to 250 MB is penalised too; `active` is about
 * 7 MB, so 8 a day is under 60 MB. Our choice: the intervals, the cap (the schedule makes 14 a day), the spacing and the holds.
 */
const CELESTRAK: SourcePlan = {
  id: 'celestrak', label: 'CelesTrak', spacingMs: 10_000, capPerDay: 16, holdsMs: [6 * HOUR_MS, 24 * HOUR_MS], maxBytes: 16 * MB,
  judge(status, body) {
    // "GP data has not updated since your last successful download of GROUP=...": about this group only (another program on this network may have fetched it)
    if ((status === 403 || status === 200) && /has not updated since your last/i.test(text(body.subarray(0, 2048)))) return 'unchanged';
    // an unknown group and other refusals are plain text with a 200
    const rows = status === 200 ? jsonOf(body) : undefined;
    return Array.isArray(rows) && rows.length > 0 ? 'ok' : 'failed';
  },
  jobs: CELESTRAK_GROUPS.map((g) => ({ key: celestrakKey(g), url: () => celestrakUpstream(g), nextAt: every(g === 'active' ? 3 * HOUR_MS : 12 * HOUR_MS) })),
};

const WEEK_DAYS = 7;
/**
 * Tables that reach a month or more ahead are asked for weekly, each on its own weekday: after the first fill, or after an outage that made them all due
 * at once, a table comes back on its weekday (1 to 7 days later) and then every 7 days.
 */
const weekly = (slot: number) => (endMs: number): number => {
  const today = Math.floor(endMs / DAY_MS) % WEEK_DAYS;
  return endMs + (((slot - today + WEEK_DAYS) % WEEK_DAYS) || WEEK_DAYS) * DAY_MS;
};
const LONG_WINDOW_MS = 30 * DAY_MS;

/**
 * JPL Horizons. Published (JPL SSD API fair-use policy): one request at a time, keep and reuse answers, no redundant requests, back off instead of
 * retrying, a User-Agent that names the product, its version and a contact. No number is published, so the intervals, the spacing, the cap (the schedule makes
 * about 47 a day, 80 on the first) and the holds are our choice.
 */
const HORIZONS: SourcePlan = {
  id: 'horizons', label: 'JPL Horizons', spacingMs: 5_000, capPerDay: 120, holdsMs: [1, 2, 4, 8, 16, 24].map((h) => h * HOUR_MS), maxBytes: 2 * MB,
  judge(status, body) {
    if (status !== 200 && status !== 400) return 'failed';
    const d = jsonOf(body);
    // the table the engine's parser reads; without it the text says why there is none for this target
    if (status === 200 && typeof d?.result === 'string' && d.result.includes('$$SOE') && d.result.includes('$$EOE')) return 'ok';
    return typeof d?.result === 'string' || d?.error || d?.message ? 'refused' : 'failed';
  },
  jobs: HORIZONS_TARGETS.map((r, i) => ({ key: horizonsKey(r), url: (now: number) => horizonsUpstream(r, now), nextAt: r[4] >= LONG_WINDOW_MS ? weekly(i % WEEK_DAYS) : every(DAY_MS), usefulMs: r[4] })),
};

/** NASA MMGIS waypoint layers: two files of about 0.6 MB. No published limit; every number is our choice. */
const MMGIS: SourcePlan = {
  id: 'mmgis', label: 'NASA MMGIS', spacingMs: 5_000, capPerDay: 6, holdsMs: [6, 12, 24].map((h) => h * HOUR_MS), maxBytes: 4 * MB,
  judge(status, body) {
    const d = status === 200 ? jsonOf(body) : undefined;
    return d?.type === 'FeatureCollection' && Array.isArray(d.features) ? 'ok' : 'failed';
  },
  jobs: MMGIS_FILES.map((f) => ({ key: mmgisKey(f), url: () => mmgisUpstream(f), nextAt: every(12 * HOUR_MS) })),
};

/** MAST (STScI): two collections x ten targets. No published limit; every number is our choice. */
const MAST: SourcePlan = {
  id: 'mast', label: 'MAST', spacingMs: 10_000, capPerDay: 30, holdsMs: [1, 2, 4, 8, 16, 24].map((h) => h * HOUR_MS), maxBytes: 4 * MB,
  judge(status, body) {
    const d = status === 200 ? jsonOf(body) : undefined;
    return d?.status === 'COMPLETE' && Array.isArray(d.data) ? 'ok' : 'failed';
  },
  jobs: MAST_COLLECTIONS.flatMap((c) => MAST_TARGETS.map((t) => ({ key: mastKey(c, t), url: (now: number) => mastUpstream(c, t, now), nextAt: every(DAY_MS) }))),
};

export const PLANS: Readonly<Record<SourceId, SourcePlan>> = { celestrak: CELESTRAK, horizons: HORIZONS, mmgis: MMGIS, mast: MAST };
