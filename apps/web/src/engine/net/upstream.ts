/**
 * Where a request to a data source really goes. The one plug-in point for upstreams that browsers cannot call directly
 * (no CORS headers, cookies, secrets): connectors never know, `guarded-fetch.ts` asks `resolveUpstream` and rewrites the URL.
 *
 *  - `direct`: the browser calls the source itself (the default for every source)
 *  - `relay`: the relay at `base` answers (rate-limited sources: from the copies its server collects on its own schedule, see docs/reference.md "Standard: where data is fetched"); the original URL goes after the base as `?url=<encoded>`
 *  - `static`: a file shipped with the app answers instead of the source (`path`, relative to the app root)
 */

export type Upstream =
  | { kind: 'direct' }
  | { kind: 'relay'; base: string }
  | { kind: 'static'; path: string };

const DIRECT: Upstream = { kind: 'direct' };

/** Source id (the keys of `LIMITS`) -> upstream. A source not listed is `direct`. */
export type UpstreamTable = Readonly<Record<string, Upstream>>;

/**
 * The deployment's default table, the standard of docs/reference.md ("Standard: where data is fetched"):
 *  - rate-limited APIs go through the relay at `relayBase` (default `/relay`, same origin), whose server collects one copy for all visitors: Horizons, MAST, the MMGIS
 *    waypoint layers and CelesTrak (generic calls as `<relayBase>?url=<encoded>`).
 *  - credentialed sources pass through the relay, never kept: DISCOS, Space-Track (`POST <relayBase>/spacetrack`, `connectors/spacetrack.ts`). Horizons, DISCOS, MAST
 *    and the MMGIS layers send no CORS headers (the layers were blocked in Edge although curl sees them); Space-Track also logs in with a cross-site cookie.
 *  - live data stays direct: the launches of Launch Library 2 (polled every 15 min, its limit is per visitor IP; with or without the user's token), DSN and the ISS;
 *    so do large files and lookups with open CORS (news, Wikimedia, images, tiles, MPCORB).
 * `celestrakDirect` takes CelesTrak off the relay for a deployment whose relay cannot reach it (it then gets no shared copy and is rate limited per browser).
 */
export function defaultUpstreams(opts: { relayBase?: string; celestrakDirect?: boolean } = {}): UpstreamTable {
  const relay: Upstream = { kind: 'relay', base: opts.relayBase ?? '/relay' };
  return {
    horizons: relay, mmgis: relay, 'spacetrack:query': relay, 'spacetrack:login': relay, 'spacetrack:logout': relay, discos: relay, mast: relay,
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
