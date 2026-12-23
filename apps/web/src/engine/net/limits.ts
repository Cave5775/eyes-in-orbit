/**
 * Per-source request limits: the published limit (with the page that states it) and the cap this app enforces below it.
 * Every outgoing request goes through `net/limiter.ts`, which reads this table. "unpublished" means the source states no
 * number; the cap is then a conservative choice made here. A source not listed falls back to `other`.
 */
export interface SourceLimit {
  label: string;
  /** where the published limit is stated, or `unpublished` */
  policy: string;
  /** minimum gap between two requests (ms) */
  minSpacingMs: number;
  /** attempts per minute / hour / day, counted per attempt (before the request is sent) */
  perMinute?: number;
  perHour?: number;
  perDay?: number;
  /** extra hourly cap for `demand` calls (user-triggered lookups), on top of the total `perHour` */
  demandPerHour?: number;
  /** HTTP status -> shortest block (ms) when the source answers it; a longer Retry-After wins */
  blockOn?: Record<number, number>;
  /** after `count` failed responses within `windowMs` stop for `blockMs` */
  failureStop?: { count: number; windowMs: number; blockMs: number };
  /** statuses that are the relay's own report and not a refusal by the source: they never count toward `failureStop` */
  notRefusals?: number[];
  /** exponential block after failures: base * 2^(n-1), at most `maxMs`; `statuses` limits it to those HTTP statuses (network errors always count) */
  backoff?: { baseMs: number; maxMs: number; statuses?: number[] };
  /** longest wait a poll caller sits out for the spacing gap (default 15 s); longer gaps are rescheduled */
  maxWaitMs?: number;
  /**
   * The host's block answers (403/429 from a CDN) carry no CORS headers, so the browser hides them behind a bare fetch
   * `TypeError`; so does a captive portal, an ad blocker or a failed preflight. For these sources such a failure while online
   * backs off for minutes (never toward `failureStop`, never the hours-long blocks) so the app does not keep retrying a host that
   * may block it; the block is lifted when the upstream (direct, relay) changes. See `Limiter.recordOpaque`.
   */
  opaqueIsAnswer?: boolean;
}

const MIN = 60_000, HOUR = 3_600_000;

export const LIMITS: Record<string, SourceLimit> = {
  // https://celestrak.org/usage-policy.php : one download per group per 3 h (cache TTL), stop after repeated non-200 answers.
  // By default the call goes to the relay, whose hourly cache answers most of them (the relay itself downloads a group at most every 2 h).
  // A 403 is CelesTrak's own refusal of a repeat download (the relay passes it on only when it has no stale copy): 3 h. A 429 or 503 is
  // more likely the relay's own "budget used up / backing off" with a Retry-After (which wins when longer), so 429 blocks 30 min, not hours
  celestrak: {
    label: 'CelesTrak', policy: 'https://celestrak.org/usage-policy.php',
    minSpacingMs: 2000, perHour: 15, opaqueIsAnswer: true,
    blockOn: { 403: 3 * HOUR, 429: 30 * MIN },
    failureStop: { count: 3, windowMs: 2 * HOUR, blockMs: 24 * HOUR },
    // relay: 409 = this group was already downloaded in this update cycle, 502 / 504 = CelesTrak could not be reached (the connector's gates hold these back)
    notRefusals: [409, 502, 504],
  },
  // https://www.space-track.org/documentation : < 30 requests/min and < 300/h; we ask far less
  'spacetrack:login': {
    label: 'Space-Track login', policy: 'https://www.space-track.org/documentation',
    minSpacingMs: 5000, perHour: 4,
  },
  'spacetrack:query': {
    label: 'Space-Track GP query', policy: 'https://www.space-track.org/documentation',
    minSpacingMs: 2 * HOUR, perDay: 12,
    blockOn: { 403: 6 * HOUR, 429: 6 * HOUR },
  },
  'spacetrack:logout': {
    label: 'Space-Track logout', policy: 'https://www.space-track.org/documentation',
    minSpacingMs: 1000, perHour: 8,
  },
  // https://thespacedevs.com/llapi : 15 requests/h on the free tier, per IP. The browser calls it directly (CORS is open), so each visitor has their own
  // allowance; the connector polls every 15 min, about 5 requests an hour
  ll2: {
    label: 'Launch Library 2', policy: 'https://thespacedevs.com/llapi',
    minSpacingMs: 1000, perHour: 7,
    blockOn: { 429: HOUR },
  },
  snapi: {
    label: 'Spaceflight News API', policy: 'unpublished',
    minSpacingMs: 2000, perHour: 32, demandPerHour: 20,
    blockOn: { 429: 15 * MIN },
  },
  dsn: {
    label: 'DSN Now', policy: 'unpublished',
    minSpacingMs: 4000, perHour: 800,
    backoff: { baseMs: 30_000, maxMs: 10 * MIN },
  },
  horizons: {
    label: 'JPL Horizons', policy: 'unpublished (HTTP 503 = overloaded)',
    minSpacingMs: 1500, perHour: 120,
    // the relay passes Horizons' 429/503 through (and answers 429/503 itself, with a Retry-After, when its hourly budget for Horizons is used up
    // or it is backing off) and answers 502/504 when Horizons is unreachable or slow; a longer Retry-After (exposed by the relay) wins over these floors
    blockOn: { 503: 15 * MIN, 429: 15 * MIN, 502: 15 * MIN, 504: 15 * MIN },
  },
  // https://wheretheiss.at/w/developer : about one request per second
  wheretheiss: {
    label: 'wheretheiss.at', policy: 'https://wheretheiss.at/w/developer',
    minSpacingMs: 1500, perHour: 1900,
    blockOn: { 429: 5 * MIN },
  },
  'iss-live': {
    label: 'ISS Lightstreamer', policy: 'unpublished',
    minSpacingMs: 30_000, perHour: 12, maxWaitMs: 0,
    blockOn: { 403: 15 * MIN, 429: 15 * MIN },
  },
  // https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits and the Wikimedia User-Agent policy
  wikimedia: {
    label: 'Wikidata / Wikipedia', policy: 'https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits',
    minSpacingMs: 1500, perHour: 600, perDay: 5000, opaqueIsAnswer: true,
    blockOn: { 429: 5000 },
    backoff: { baseMs: 5000, maxMs: 15 * MIN, statuses: [429] },
  },
  discos: {
    label: 'ESA DISCOS', policy: 'unpublished',
    minSpacingMs: 1000, perMinute: 10, perHour: 200,
    blockOn: { 429: 5 * MIN },
  },
  // the close-up Earth tiles (engine/tiles.ts, 4 at a time): the rate is 5 per second; a tile is downloaded once per 30 days (blob store)
  gibs: {
    label: 'NASA GIBS imagery', policy: 'unpublished',
    minSpacingMs: 200, perHour: 1000, maxWaitMs: 5000,
    blockOn: { 429: 15 * MIN, 503: 15 * MIN },
    // a network failure or a 5xx pauses all tiles for 15 s, doubling to 10 min, so a page that keeps asking cannot use up the hourly cap on a host that is down
    backoff: { baseMs: 15_000, maxMs: 10 * MIN, statuses: [500, 502, 503, 504] },
  },
  // MAST archive queries for the Sky view's image card (engine/archive.ts): on demand only, cached 6 h per body
  mast: {
    label: 'MAST archive (STScI)', policy: 'unpublished',
    minSpacingMs: 1500, perHour: 60, demandPerHour: 40,
    blockOn: { 429: 15 * MIN, 503: 15 * MIN },
  },
  // NASA MMGIS waypoint layers (engine/connectors/surface-sites.ts): two ~600 kB files every 6 h (cache TTL). A missing key answers 403 (S3 behind CloudFront), so 403 also blocks
  mmgis: {
    label: 'NASA MMGIS rover waypoints', policy: 'unpublished (NASA public data, https://github.com/NASA-AMMOS/MMGIS)',
    minSpacingMs: 1500, perHour: 8,
    blockOn: { 403: 6 * HOUR, 429: 3 * HOUR },
    backoff: { baseMs: 30 * MIN, maxMs: 12 * HOUR },
  },
  // NASA MMGIS map tiles (engine/tiles.ts): small PNGs from the same S3 + CloudFront host, kept in the blob store; 4 at a time. They are direct, not relayed like the waypoint files above (the relay's allow-list has no tile path)
  'mmgis-tiles': {
    label: 'NASA MMGIS map tiles', policy: 'unpublished (NASA public data, https://github.com/NASA-AMMOS/MMGIS)',
    minSpacingMs: 100, perHour: 3000, maxWaitMs: 5000,
    // 403 is not a block here: this S3 host answers 403 for a tile the mosaic has no file for (engine/tiles.ts remembers that tile as a miss)
    blockOn: { 429: HOUR, 503: 15 * MIN },
    backoff: { baseMs: 15_000, maxMs: 10 * MIN, statuses: [500, 502, 503, 504] },
  },
  // Minor Planet Center MPCORB (engine/connectors/minor-planets.ts): one ~70 MB gz download a month (cache TTL 30 days, a HEAD
  // on Last-Modified decides whether it is needed), so 2 attempts an hour is far more than needed; 403/429/503 block for hours, failures back off from 1 h to 12 h
  mpcorb: {
    label: 'Minor Planet Center MPCORB', policy: 'unpublished (https://www.minorplanetcenter.net/iau/MPCORB.html: the file is updated daily, software may include it with the header and credit)',
    minSpacingMs: 60_000, perHour: 2, perDay: 6, maxWaitMs: 0, opaqueIsAnswer: true,
    blockOn: { 403: 6 * HOUR, 429: 6 * HOUR, 503: 3 * HOUR },
    backoff: { baseMs: HOUR, maxMs: 12 * HOUR },
  },
  // the HEAD staleness check of the same download (engine/connectors/minor-planets.ts): its own source so the GET after it is not held back by the 60 s spacing above
  'mpcorb-head': {
    label: 'Minor Planet Center MPCORB (HEAD)', policy: 'unpublished',
    minSpacingMs: 5000, perHour: 4, perDay: 12, maxWaitMs: 0,
    blockOn: { 403: 6 * HOUR, 429: 6 * HOUR, 503: 3 * HOUR },
  },
  // Body surface maps (engine/textures.ts): one GetMap per body, once (cached 180 days), so a few requests a session. None of these hosts publishes a rate
  // limit: the spacings and the hourly caps below (60 / 20 / 10 / 10) are this app's own politeness choices, sized to the ~20 maps a user can ask for in one
  // session and to the retries (a failed body is not asked again for 10 min, the scene backs off 2 to 30 min). Backoff counts only network errors and 429/503
  // answers: one body's 500 (a bad layer on the CGI) fails that body, it does not block the other maps of the source. Each host answers
  // Access-Control-Allow-Origin: *; a failure backs off exponentially (not flagged opaque: these hosts are not known to block without CORS headers).
  // https://planetarymaps.usgs.gov/ : USGS Astrogeology WMS, no stated limit and no access constraints (US government work); it is a CGI that renders each map on demand, so spaced out
  'usgs-maps': {
    label: 'USGS Astrogeology maps', policy: 'unpublished (https://astrogeology.usgs.gov/: free, credit USGS Astrogeology)',
    minSpacingMs: 1500, perHour: 60,
    blockOn: { 429: 15 * MIN, 503: 15 * MIN },
    backoff: { baseMs: MIN, maxMs: 30 * MIN, statuses: [429, 503] },
  },
  // https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy and https://wikitech.wikimedia.org/wiki/Robot_policy : upload.wikimedia.org serves static files through a CDN; a browser sends its own User-Agent
  'wikimedia-upload': {
    label: 'Wikimedia Commons files', policy: 'https://wikitech.wikimedia.org/wiki/Robot_policy',
    minSpacingMs: 1500, perHour: 20,
    blockOn: { 429: 5 * MIN },
    backoff: { baseMs: MIN, maxMs: 30 * MIN, statuses: [429, 503] },
  },
  // three.js example images on threejs.org (static files); the site states no limit
  threejs: {
    label: 'three.js example textures', policy: 'unpublished (static files, https://threejs.org/)',
    minSpacingMs: 2000, perHour: 10,
    blockOn: { 429: 15 * MIN },
    backoff: { baseMs: MIN, maxMs: 30 * MIN, statuses: [429, 503] },
  },
  // the Earth's base map: one 8192 x 4096 GetMap (about 3 MB) from the GIBS WMS, cached 180 days; its own source so the tile limits of 'gibs' are not used up by it
  'gibs-basemap': {
    label: 'NASA GIBS Earth base map', policy: 'unpublished (https://nasa-gibs.github.io/gibs-api-docs/, same service as gibs)',
    minSpacingMs: 1500, perHour: 10, maxWaitMs: 60_000,
    blockOn: { 429: 15 * MIN, 503: 15 * MIN },
    backoff: { baseMs: MIN, maxMs: 30 * MIN, statuses: [429, 503] },
  },
  other: { label: 'Other hosts', policy: 'unpublished', minSpacingMs: 1000, perHour: 120 },
};

/** The source a URL belongs to (host table); `other` when none matches. */
export function sourceForUrl(url: string): string {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch { /* other */ }
  const is = (d: string) => host === d || host.endsWith(`.${d}`);
  if (is('celestrak.org')) return 'celestrak';
  if (is('space-track.org')) return 'spacetrack:query';
  if (is('thespacedevs.com')) return 'll2';
  if (is('spaceflightnewsapi.net')) return 'snapi';
  if (is('eyes.nasa.gov')) return 'dsn';
  if (is('ssd.jpl.nasa.gov')) return 'horizons';
  if (is('wheretheiss.at')) return 'wheretheiss';
  if (is('wikipedia.org') || is('wikidata.org')) return 'wikimedia';
  if (is('esoc.esa.int')) return 'discos';
  if (is('gibs.earthdata.nasa.gov')) return 'gibs';
  if (is('planetarymaps.usgs.gov')) return 'usgs-maps';
  if (is('upload.wikimedia.org') || is('commons.wikimedia.org')) return 'wikimedia-upload';
  if (is('threejs.org')) return 'threejs';
  if (is('mast.stsci.edu')) return 'mast';
  if (is('mars.nasa.gov')) return 'mmgis';
  if (is('minorplanetcenter.net') || is('minorplanetcenter.org')) return 'mpcorb';
  return 'other';
}

/** The source whose limit a connector or describe feed shows in its health record. */
export const FEED_SOURCE: Record<string, string> = {
  celestrak: 'celestrak', spacetrack: 'spacetrack:query', launchlibrary: 'll2', snapi: 'snapi', dsn: 'dsn',
  horizons: 'horizons', 'horizons-bodies': 'horizons', 'iss-rest': 'wheretheiss', 'iss-live': 'iss-live',
  wikipedia: 'wikimedia', discos: 'discos', 'surface-sites': 'mmgis', 'minor-planets': 'mpcorb',
};
