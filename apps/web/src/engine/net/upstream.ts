/**
 * Where a request to a data source really goes. The one plug-in point for upstreams that browsers cannot call directly
 * (no CORS headers, cookies, secrets): connectors never know, `guarded-fetch.ts` asks `resolveUpstream` and rewrites the URL.
 *
 *  - `direct`: the browser calls the source itself (the default for every source)
 *  - `relay`: the relay at `base` forwards the call (rate-limited sources: from its hourly cache, see docs/reference.md "Standard: where data is fetched"); the original URL goes after the base as `?url=<encoded>`. `authDirect`: a call that carries an Authorization header goes direct instead, because the relay must not see or share a user's own token
 *  - `static`: a file shipped with the app answers instead of the source (`path`, relative to the app root)
 */
import { DEFAULT_LL2_BASE } from '../config';

export type Upstream =
  | { kind: 'direct' }
  | { kind: 'relay'; base: string; authDirect?: boolean }
  | { kind: 'static'; path: string };

const DIRECT: Upstream = { kind: 'direct' };

/** Source id (the keys of `LIMITS`) -> upstream. A source not listed is `direct`. */
export type UpstreamTable = Readonly<Record<string, Upstream>>;

/**
 * The deployment's default table, the standard of docs/reference.md ("Standard: where data is fetched"):
 *  - rate-limited APIs go through the relay at `relayBase` (default `/relay`, same origin), which keeps an hourly cache for all visitors: Horizons, MAST, the MMGIS
 *    waypoint layers, CelesTrak and Launch Library 2 (generic calls as `<relayBase>?url=<encoded>`). Launch Library 2 with the user's own token is the exception
 *    (`authDirect`): the relay must not see or share it, so that call goes direct.
 *  - credentialed sources go through the relay uncached: DISCOS, Space-Track (`POST <relayBase>/spacetrack`, `connectors/spacetrack.ts`). Horizons, DISCOS, MAST
 *    and the MMGIS layers send no CORS headers (the layers were blocked in Edge although curl sees them); Space-Track also logs in with a cross-site cookie.
 *  - constantly streaming and large-file sources stay direct (DSN, wheretheiss.at, ISS Lightstreamer, news, Wikimedia, images, tiles, MPCORB).
 * `celestrakDirect` takes CelesTrak off the relay for a deployment whose relay cannot reach it (it then gets no shared cache and is rate limited per browser).
 */
export function defaultUpstreams(opts: { relayBase?: string; celestrakDirect?: boolean; ll2Base?: string } = {}): UpstreamTable {
  const relay: Upstream = { kind: 'relay', base: opts.relayBase ?? '/relay' };
  return {
    horizons: relay, mmgis: relay, 'spacetrack:query': relay, 'spacetrack:login': relay, 'spacetrack:logout': relay, discos: relay, mast: relay,
    // the relay's allow-list has the public Launch Library 2 only: a deployment that points `ll2Base` elsewhere calls it directly
    ...(opts.ll2Base === undefined || opts.ll2Base === DEFAULT_LL2_BASE ? { ll2: { ...relay, authDirect: true } } : {}),
    ...(opts.celestrakDirect ? {} : { celestrak: relay }),
  };
}

let table: UpstreamTable = defaultUpstreams();

/** The upstream of `source`. */
export const resolveUpstream = (source: string, overrides: UpstreamTable = table): Upstream => overrides[source] ?? DIRECT;

/** Replace the process-wide table (the data worker at startup, from the deployment's choice); returns the previous one. */
export function setUpstreams(next: UpstreamTable): UpstreamTable {
  const prev = table;
  table = next;
  return prev;
}

let appBase: string | undefined;

/**
 * The absolute URL of the app root (`self.location.origin + import.meta.env.BASE_URL`), which relative relay bases and static
 * paths resolve against. A worker's own location is its script under `/assets/`, and a sub-path deploy is not the origin root, so
 * the data worker must set this at startup. Returns the previous value.
 */
export function setAppBase(base: string | undefined): string | undefined {
  const prev = appBase;
  appBase = base;
  return prev;
}

const resolveAgainst = (path: string, base: string | undefined): string => (base ? new URL(path, base).toString() : path);

/**
 * The URL to request for `url` under `upstream`. A relative relay base (`/relay`) or static path is resolved against `base`
 * (default the one set by `setAppBase`; with none it stays relative).
 */
export function applyUpstream(upstream: Upstream, url: string, base: string | undefined = appBase): string {
  switch (upstream.kind) {
    case 'direct': return url;
    case 'relay': {
      const b = resolveAgainst(upstream.base, base);
      return `${b}${b.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}`;
    }
    case 'static': return resolveAgainst(upstream.path, base);
  }
}
