// The request shapes of the cached sources. A shared cache and budget must not be spent on URLs the app never sends (a made-up query
// would use up the hourly budget of every visitor, a made-up CelesTrak group earns a 403 for the whole source), so each cached source
// accepts only what the engine's connectors build, and answers 403 to anything else before the cache, the budget or the upstream.
//
// A shape takes the parsed URL and the server's time and returns the CANONICAL key part (built from the validated values, not from the
// raw query string), or null. The answer then depends on the key alone. A new cached source needs its shape registered here
// (docs/reference.md, "Standard: where data is fetched"); apps/web/test/relay-shapes.test.ts builds every URL from the real connectors and asserts
// that each one is accepted, at 00:00, 12:00 and 23:59 UTC, and that the data lists below equal the engine's tables.
import { CELESTRAK_GROUPS, HORIZONS_TARGETS, MAST_TARGETS, MAST_WINDOW_YEARS } from './shapes-data';

export type Shape = (url: URL, nowMs: number) => string | null;

const DAY_MS = 86_400_000;

/** every parameter name exactly once and no other: the values by name, or null */
function exactParams(url: URL, names: readonly string[]): Record<string, string> | null {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of url.searchParams) {
    n++;
    if (!names.includes(k) || k in out) return null;
    out[k] = v;
  }
  return n === names.length ? out : null;
}

const hzTime = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const HZ_FIXED: Record<string, string> = {
  format: 'json', OBJ_DATA: 'NO', MAKE_EPHEM: 'YES', EPHEM_TYPE: 'VECTORS', REF_PLANE: 'FRAME', VEC_TABLE: '2', CSV_FORMAT: 'YES', OUT_UNITS: 'KM-S',
};
const HZ_NAMES = [...Object.keys(HZ_FIXED), 'COMMAND', 'CENTER', 'STEP_SIZE', 'START_TIME', 'STOP_TIME'];
const HZ_ROWS = new Map(HORIZONS_TARGETS.map((r) => [`${r[0]}|${r[1]}|${r[2]}`, r]));
const unquote = (v: string | undefined): string | undefined => (v && /^'[^']*'$/.test(v) ? v.slice(1, -1) : undefined);

/**
 * Horizons: GET, exactly the parameters the connectors send, COMMAND / CENTER / STEP_SIZE from the target table, and the window the engine
 * builds (the start of a UTC day minus the target's past span, the start of the next day plus its future span). The day may be the server's
 * today or a day either side (a visitor's clock, and the minutes around midnight UTC).
 */
export const horizonsShape: Shape = (url, nowMs) => {
  if (url.pathname !== '/api/horizons.api') return null;
  const p = exactParams(url, HZ_NAMES);
  if (!p) return null;
  for (const [k, v] of Object.entries(HZ_FIXED)) if (p[k] !== v) return null;
  const command = unquote(p.COMMAND), center = unquote(p.CENTER), step = unquote(p.STEP_SIZE), start = unquote(p.START_TIME), stop = unquote(p.STOP_TIME);
  if (!command || !center || !step || !start || !stop) return null;
  const m = /^(\d{1,6}) m$/.exec(step);
  const row = m && HZ_ROWS.get(`${command}|${center}|${Number(m[1])}`);
  if (!row) return null;
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  for (const day of [today - DAY_MS, today, today + DAY_MS]) {
    if (start === hzTime(day - row[3]) && stop === hzTime(day + DAY_MS + row[4])) return `horizons ${command} ${center} ${row[2]} ${start} ${stop}`;
  }
  return null;
};

/** CelesTrak: exactly GROUP (one the app downloads) and FORMAT=json */
export const celestrakShape: Shape = (url) => {
  if (url.pathname !== '/NORAD/elements/gp.php') return null;
  const p = exactParams(url, ['GROUP', 'FORMAT']);
  return p && p.FORMAT === 'json' && CELESTRAK_GROUPS.includes(p.GROUP) ? `celestrak ${p.GROUP}` : null;
};

const LL2_LISTS: Record<string, string> = {
  '/2.3.0/launches/upcoming/': 'limit=15&mode=detailed&ordering=net',
  '/2.3.0/launches/previous/': 'limit=10&mode=detailed&ordering=-net',
};
/** Launch Library 2: the two list calls of the launchlibrary connector, with their fixed parameters */
export const ll2Shape: Shape = (url) => {
  const want = LL2_LISTS[url.pathname];
  if (!want) return null;
  const fixed = Object.fromEntries(new URLSearchParams(want));
  const p = exactParams(url, Object.keys(fixed));
  return p && Object.entries(fixed).every(([k, v]) => p[k] === v) ? `ll2 ${url.pathname}` : null;
};

const MMGIS_FILES = new Set(['/mmgis-maps/M20/Layers/json/M20_waypoints.json', '/mmgis-maps/MSL/Layers/json/MSL_waypoints.json']);
/** MMGIS: the two waypoint files, no query */
export const mmgisShape: Shape = (url) => (MMGIS_FILES.has(url.pathname) && url.search === '' ? `mmgis ${url.pathname}` : null);

const MAST_COLUMNS = 'obs_collection,instrument_name,filters,target_name,t_min,t_exptime,obs_id,obsid,jpegURL,proposal_id,calib_level';
const MJD_UNIX_EPOCH = 40587;
const MAST_REQUEST_MAX = 1500;
/**
 * MAST: GET `?request=<json>` in the shape of archive.ts: one collection, one of the app's target names, observations since the MJD of the
 * server's today minus the app's window, or a day either side (a visitor's clock). So at most 60 different requests exist at any time.
 */
export const mastShape: Shape = (url, nowMs) => {
  if (url.pathname !== '/api/v0/invoke') return null;
  const p = exactParams(url, ['request']);
  if (!p || p.request.length > MAST_REQUEST_MAX) return null;
  let r: any;
  try {
    r = JSON.parse(p.request);
  } catch {
    return null;
  }
  const f = r?.params?.filters;
  if (!r || r.service !== 'Mast.Caom.Filtered' || r.format !== 'json' || r.pagesize !== 1000 || r.page !== 1 || r.params?.columns !== MAST_COLUMNS) return null;
  if (Object.keys(r).length !== 5 || Object.keys(r.params).length !== 2 || !Array.isArray(f) || f.length !== 4) return null;
  const one = (i: number, name: string): unknown => (f[i]?.paramName === name && Array.isArray(f[i].values) && f[i].values.length === 1 && Object.keys(f[i]).length === 2 ? f[i].values[0] : undefined);
  const collection = one(0, 'obs_collection'), type = one(1, 'dataproduct_type'), target = one(2, 'target_name'), since = one(3, 't_min') as { min?: unknown; max?: unknown } | undefined;
  if ((collection !== 'HST' && collection !== 'JWST') || type !== 'image') return null;
  if (typeof target !== 'string' || !MAST_TARGETS.includes(target)) return null;
  const day = Math.floor(nowMs / DAY_MS - MAST_WINDOW_YEARS * 365.25 + MJD_UNIX_EPOCH);
  if (!since || Object.keys(since).length !== 2 || !Number.isInteger(since.min) || Math.abs((since.min as number) - day) > 1 || since.max !== 99999) return null;
  return `mast ${collection} ${target} ${since.min}`;
};
