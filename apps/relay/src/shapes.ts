// The requests of the shared sources (CelesTrak, Horizons, MMGIS, MAST): one key per answer, the check that a visitor's URL asks for one of them, and the
// URL the server itself sends for it.
//
// A shape takes the parsed URL of a visitor and the server's time and returns the key (built from the validated values, not from the raw query string),
// or null: the relay then answers 403. The key has no date: a Horizons table is looked up by its target, so whoever asks for today's window gets the
// newest collected table. The URLs the collector sends are built here from the server's own tables, never from a visitor's URL. A new shared source needs
// both here and a plan in schedule.ts (docs/reference.md, "Standard: where data is fetched"); apps/web/test/relay-shapes.test.ts builds every URL from
// the engine's connectors and asserts that each is accepted, that the server's own URLs equal them, and that the data lists equal the engine's tables.
import { CELESTRAK_GROUPS, HORIZONS_TARGETS, HORIZONS_VALID_UNTIL, MAST_TARGETS, MAST_WINDOW_YEARS, type HorizonsTargetRow } from './shapes-data';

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
const HZ_API = 'https://ssd.jpl.nasa.gov/api/horizons.api';

/** includes the window: a target whose window changes is another table */
export const horizonsKey = (r: HorizonsTargetRow): string => `horizons ${r[0]} ${r[1]} ${r[2]}m -${r[3]}+${r[4]}`;

/** the window of a table asked for on the UTC day `day` */
const horizonsWindow = (r: HorizonsTargetRow, day: number): [start: string, stop: string] => [hzTime(day - r[3]), hzTime(day + DAY_MS + r[4])];

/** The request for one target at `nowMs`: the one the engine's connectors build (`horizonsUrl`, `bodyUrl`). */
export function horizonsUpstream(r: HorizonsTargetRow, nowMs: number): string {
  const [start, stop] = horizonsWindow(r, Math.floor(nowMs / DAY_MS) * DAY_MS);
  const f = HZ_FIXED;
  return `${HZ_API}?${new URLSearchParams({
    format: f.format, COMMAND: `'${r[0]}'`, OBJ_DATA: f.OBJ_DATA, MAKE_EPHEM: f.MAKE_EPHEM, EPHEM_TYPE: f.EPHEM_TYPE, CENTER: `'${r[1]}'`, REF_PLANE: f.REF_PLANE,
    START_TIME: `'${start}'`, STOP_TIME: `'${stop}'`, STEP_SIZE: `'${r[2]} m'`, VEC_TABLE: f.VEC_TABLE, CSV_FORMAT: f.CSV_FORMAT, OUT_UNITS: f.OUT_UNITS,
  })}`;
}
/** Whether the target's record still covers the whole window of a request at `nowMs` (the engine's `activeBodyTargets`). */
export function horizonsCovered(r: HorizonsTargetRow, nowMs: number): boolean {
  const last = HORIZONS_VALID_UNTIL[r[0]];
  return !last || Math.floor(nowMs / DAY_MS) * DAY_MS + DAY_MS + r[4] <= Date.parse(`${last}T00:00:00Z`) + DAY_MS;
}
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
    const [from, to] = horizonsWindow(row, day);
    if (start === from && stop === to) return horizonsKey(row);
  }
  return null;
};

export const celestrakKey = (group: string): string => `celestrak ${group}`;
export const celestrakUpstream = (group: string): string => `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=json`;
/** CelesTrak: exactly GROUP (one the app downloads) and FORMAT=json */
export const celestrakShape: Shape = (url) => {
  if (url.pathname !== '/NORAD/elements/gp.php') return null;
  const p = exactParams(url, ['GROUP', 'FORMAT']);
  return p && p.FORMAT === 'json' && CELESTRAK_GROUPS.includes(p.GROUP) ? celestrakKey(p.GROUP) : null;
};

export const MMGIS_FILES: readonly string[] = ['/mmgis-maps/M20/Layers/json/M20_waypoints.json', '/mmgis-maps/MSL/Layers/json/MSL_waypoints.json'];
export const mmgisKey = (path: string): string => `mmgis ${path}`;
export const mmgisUpstream = (path: string): string => `https://mars.nasa.gov${path}`;
/** MMGIS: the two waypoint files, no query */
export const mmgisShape: Shape = (url) => (MMGIS_FILES.includes(url.pathname) && url.search === '' ? mmgisKey(url.pathname) : null);

const MAST_COLUMNS = 'obs_collection,instrument_name,filters,target_name,t_min,t_exptime,obs_id,obsid,jpegURL,proposal_id,calib_level';
const MJD_UNIX_EPOCH = 40587;
const MAST_REQUEST_MAX = 1500;
export const MAST_COLLECTIONS: readonly string[] = ['HST', 'JWST'];
/** the first day of the app's window (MJD) */
const mastSince = (nowMs: number): number => Math.floor(nowMs / DAY_MS - MAST_WINDOW_YEARS * 365.25 + MJD_UNIX_EPOCH);

export const mastKey = (collection: string, target: string): string => `mast ${collection} ${target}`;
/** The request for one list at `nowMs`: the one the engine builds (`mastUrl` in archive.ts). */
export const mastUpstream = (collection: string, target: string, nowMs: number): string => `https://mast.stsci.edu/api/v0/invoke?request=${encodeURIComponent(JSON.stringify({
  service: 'Mast.Caom.Filtered', format: 'json',
  params: {
    columns: MAST_COLUMNS,
    filters: [
      { paramName: 'obs_collection', values: [collection] },
      { paramName: 'dataproduct_type', values: ['image'] },
      { paramName: 'target_name', values: [target] },
      { paramName: 't_min', values: [{ min: mastSince(nowMs), max: 99999 }] },
    ],
  },
  pagesize: 1000, page: 1,
}))}`;
/**
 * MAST: GET `?request=<json>` in the shape of archive.ts: one collection, one of the app's target names, observations since the MJD of the
 * server's today minus the app's window, or a day either side (a visitor's clock).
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
  if (typeof collection !== 'string' || !MAST_COLLECTIONS.includes(collection) || type !== 'image') return null;
  if (typeof target !== 'string' || !MAST_TARGETS.includes(target)) return null;
  if (!since || Object.keys(since).length !== 2 || !Number.isInteger(since.min) || Math.abs((since.min as number) - mastSince(nowMs)) > 1 || since.max !== 99999) return null;
  return mastKey(collection, target);
};
