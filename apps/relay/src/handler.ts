// Allow-listed pass-through for the upstreams that send no CORS headers, with an hourly cache for the rate-limited ones.
//
// A pure Web-standard `(req: Request) => Promise<Response>` with an injected `fetch` and an injected `RelayCache`, so the
// same code runs under Node 24 (src/node.ts), the Vite dev server, Cloudflare Workers, Deno and Vercel edge. The standard
// (docs/reference.md, "Standard: where data is fetched"): a rate-limited public API is fetched once per hour for all visitors
// together (one cached copy, one upstream call for concurrent identical requests, a per-source hourly budget); anything with
// a credential passes through and is never cached or shared. The only state is that cache and the budget counters, both in
// memory. The handler holds no keys and never logs: there is no console call in this file, and error texts never contain a
// request header, a request body or a credential.
//
// Contract (the browser engine codes to it):
//   GET|HEAD|POST <base>?url=<encodeURIComponent(upstream URL)>   generic pass-through, allow-listed
//   POST <base>/spacetrack  {identity, password, query}           login, one query, logout, in one request
//   OPTIONS                                                         CORS preflight

import { createMemoryCache, type CachedAnswer, type RelayCache } from './cache';
import { createGovernor, HOUR_MS, MAX_BACKOFF_MS, type SourceLimits } from './governor';
import { celestrakShape, horizonsShape, mastShape, mmgisShape, type Shape } from './shapes';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RelayOptions {
  /** the fetch used for every upstream call (inject a fake in tests) */
  fetch: FetchLike;
  /** where the handler is mounted; the path after it picks the route */
  base?: string;
  /** Origins that may call the relay from another origin ('*' allows any). Unset: same-origin only, no CORS headers.
   *  An array is read on every request, so a host may fill it in after it knows its own address. */
  allowedOrigins?: string[] | '*';
  userAgent?: string;
  /** where answers of the cached sources are kept (default: an in-memory LRU of 64 MB); `false` turns the cache and the budgets off */
  cache?: RelayCache | false;
  /** clock and sleep, injected by tests */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** a caller of a cached source waits at most this long (default 30 s, under the 45-60 s limit of a host): then 503 with Retry-After, or the stale copy; the upstream call goes on */
  queueDeadlineMs?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** total budget of one Space-Track request (login + query + logout) */
  spacetrackBudgetMs?: number;
}

/** Generic, no personal data: says what the client is and nothing about who runs it. */
export const DEFAULT_USER_AGENT = 'EyesInOrbit-relay/0.2 (allow-listed pass-through, hourly cache)';

// Per upstream call, covering the headers and the whole body. Horizons answers in a few seconds, MAST invoke and a
// large DISCOS page in up to about 20 s; 45 s leaves room for a slow upstream yet stays under the 60 s limit that
// most fetch-handler hosts (edge functions, reverse proxies) put on one request.
export const DEFAULT_TIMEOUT_MS = 45_000;
// Space-Track makes three calls in one request, so they share one budget below the same 60 s host limit; the logout
// gets a short slice of its own so a slow logout can never push the answer past the budget.
export const DEFAULT_SPACETRACK_BUDGET_MS = 55_000;
export const LOGOUT_TIMEOUT_MS = 4_000;
// Cap on one upstream response. The largest legitimate answer is a Space-Track GP group or a MAST product list
// (a few MB, up to ~25 MB for a very large group); 32 MiB covers that and stops a hostile or broken upstream from
// streaming an unbounded body through the host's memory and bandwidth.
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
// A request body (MAST invoke JSON, Horizons POST) is small; it is buffered so a redirect can replay it.
export const MAX_REQUEST_BYTES = 1024 * 1024;
// Redirect hops followed, each one re-checked against the allow-list.
export const MAX_REDIRECTS = 4;

/** The cache policy of one rate-limited source: how long an answer is fresh, what the relay itself may ask of the upstream, and what counts as a real answer. */
export interface CachePolicy extends SourceLimits {
  /** an answer is served from the cache for this long (ms) */
  ttlMs: number;
  /** a 200 answer is kept this long (ms, from the time it was fetched); beyond `ttlMs` it is only a fallback when the upstream cannot be asked */
  keepMs: number;
  /** the largest answer worth keeping (bytes); a larger one is passed on once, not kept, and not asked for again for `ttlMs` */
  maxBytes: number;
  /** the requests the app makes (shapes.ts): the canonical key of a URL it may send, null for anything else (403) */
  shape: Shape;
  /** the 200 answers some upstreams send for an overload or a bad request must not be kept for an hour */
  valid: (body: Uint8Array) => boolean;
  /**
   * An upstream refusal that is about this one request only ("you already have this data"), not about the caller: the key is left alone for
   * `backoffFloorMs`, the source is not, and a caller without a stale copy gets 409 (never the 403 of a real block).
   */
  repeat?: (status: number, body: Uint8Array) => boolean;
}

interface AllowEntry {
  origin: string;
  pathPrefix: string;
  methods: string[];
  /** the only upstream that receives the client's Authorization header (never cached, never shared) */
  auth?: boolean;
  /** present: this source is cached and budgeted (hourly, shared by all visitors); absent: passed through, `cache-control: no-store` */
  cache?: CachePolicy;
}

const MIN_MS = 60_000;
const MB = 1024 * 1024;
const DAY_MS = 24 * HOUR_MS;
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
function jsonOf(b: Uint8Array): any {
  try {
    return JSON.parse(text(b));
  } catch {
    return undefined;
  }
}

// Horizons answers HTTP 200 with {"error": ...} or a "result" that is an error text when it is overloaded or the request is wrong;
// the engine's parser (parseHorizonsVectors) takes only a result with the $$SOE .. $$EOE table, so only that is kept.
const horizonsValid = (b: Uint8Array): boolean => {
  const r = jsonOf(b)?.result;
  return typeof r === 'string' && r.includes('$$SOE') && r.includes('$$EOE');
};
// the waypoint layers are GeoJSON (surface-sites parser: a FeatureCollection with a features array)
const geoJsonValid = (b: Uint8Array): boolean => {
  const d = jsonOf(b);
  return d?.type === 'FeatureCollection' && Array.isArray(d.features);
};
// MAST answers {"status": "COMPLETE", "data": [...]}; an error status or an HTML page is not kept
const mastValid = (b: Uint8Array): boolean => {
  const d = jsonOf(b);
  return !!d && typeof d === 'object' && d.status === 'COMPLETE' && Array.isArray(d.data);
};
// CelesTrak sends plain text with HTTP 200 for "GP data has not updated since your last download" and for an unknown group; the engine
// (parseOmmJson) takes a JSON array, so only a non-empty array is kept
const celestrakValid = (b: Uint8Array): boolean => {
  let i = 0;
  while (i < b.length && b[i] <= 32) i++;
  let j = b.length;
  while (j > i && b[j - 1] <= 32) j--;
  return j - i > 2 && b[i] === 0x5b /* [ */ && b[j - 1] === 0x5d /* ] */ && Array.isArray(jsonOf(b));
};
// "GP data has not updated since your last successful download of GROUP=active." with HTTP 403: one download per group and update (every
// 2 h) and IP address (https://celestrak.org/NORAD/documentation/gp-data-formats.php). It follows a relay restart (the cache is in memory)
// or another program on the same network, and says nothing about the other groups
const celestrakRepeat = (status: number, b: Uint8Array): boolean => status === 403 && /has not updated since your last/i.test(text(b));

// maxBytes is the largest answer expected: a Horizons table is about 0.1-0.3 MB, a waypoint file 0.7 MB, a CelesTrak group up to about 8 MB (`active`).
// The cache policy of every source, in the allow-list entries (one table). The upstream budgets count our calls for all visitors together.
// Default lifetime 1 h; an answer is kept 24 h as a fallback for an upstream that is down, over budget or backing us off.
const HORIZONS: CachePolicy = {
  // ~80 targets (the probes and the bodies) are one set per UTC day (the engine rounds the window to the day): one hour needs at most 80 calls, 160 leaves headroom
  source: 'horizons', shape: horizonsShape, maxBytes: 2 * MB, ttlMs: HOUR_MS, keepMs: DAY_MS, budgetPerHour: 160, concurrency: 2, spacingMs: 400, backoffFloorMs: 15 * MIN_MS, valid: horizonsValid,
};
const MMGIS: CachePolicy = {
  // two ~600 kB files; the engine asks every 6 h
  source: 'mmgis', shape: mmgisShape, maxBytes: 4 * MB, ttlMs: HOUR_MS, keepMs: DAY_MS, budgetPerHour: 12, concurrency: 1, spacingMs: 1000, backoffFloorMs: HOUR_MS, valid: geoJsonValid,
};
const MAST: CachePolicy = {
  source: 'mast', reservePerHour: 0, shape: mastShape, maxBytes: 4 * MB, ttlMs: HOUR_MS, keepMs: DAY_MS, budgetPerHour: 60, concurrency: 2, spacingMs: 500, backoffFloorMs: 15 * MIN_MS, valid: mastValid,
};
const CELESTRAK: CachePolicy = {
  // 2 h, not 1 h: CelesTrak answers 403 to a repeat download of a group before its data updates, about every 2 h
  // (https://celestrak.org/usage-policy.php), so a shorter lifetime would make the relay itself trigger the block. ~12 groups per 2 h; 30 an hour leaves headroom for new groups
  source: 'celestrak', shape: celestrakShape, maxBytes: 16 * MB, ttlMs: 2 * HOUR_MS, keepMs: DAY_MS, budgetPerHour: 30, concurrency: 1, spacingMs: 2000, backoffFloorMs: HOUR_MS, valid: celestrakValid, repeat: celestrakRepeat,
};

// Exact scheme + host (no port), path prefix. POST only where the upstream needs it.
export const ALLOW_LIST: readonly AllowEntry[] = [
  { origin: 'https://ssd.jpl.nasa.gov', pathPrefix: '/api/horizons.api', methods: ['GET', 'HEAD'], cache: HORIZONS },
  // credentialed: passed through, never cached
  { origin: 'https://discosweb.esoc.esa.int', pathPrefix: '/api/', methods: ['GET', 'HEAD'], auth: true },
  { origin: 'https://mast.stsci.edu', pathPrefix: '/api/v0/invoke', methods: ['GET', 'HEAD'], cache: MAST },
  { origin: 'https://celestrak.org', pathPrefix: '/NORAD/elements/gp.php', methods: ['GET', 'HEAD'], cache: CELESTRAK },
  // the Mars rover waypoint layers (surface-sites connector). curl sees `Access-Control-Allow-Origin: *`, but Edge on the dev machine reported no such header
  // for the same URL, so they go through the relay; the map tiles are images (CORS-clean in Edge, checked) and load directly
  { origin: 'https://mars.nasa.gov', pathPrefix: '/mmgis-maps/M20/Layers/json/', methods: ['GET', 'HEAD'], cache: MMGIS },
  { origin: 'https://mars.nasa.gov', pathPrefix: '/mmgis-maps/MSL/Layers/json/', methods: ['GET', 'HEAD'], cache: MMGIS },
];

const SPACETRACK_ORIGIN = 'https://www.space-track.org';
const SPACETRACK_QUERY_PREFIX = '/basicspacedata/query/';

const FORWARD_REQUEST_HEADERS = ['content-type'];
// DISCOS refuses a request without its API version; forwarded to discosweb only, with the Authorization header
const DISCOS_ONLY_HEADERS = ['authorization', 'discosweb-apiversion'];
const FORWARD_RESPONSE_HEADERS = ['content-type', 'last-modified', 'retry-after'];
// what a browser on another origin may read: the forwarded ones, our cache headers and the rate-limit headers
const EXPOSED_RESPONSE_HEADERS = [...FORWARD_RESPONSE_HEADERS, 'cache-control', 'age'];
/** an answer that is kept stale because the upstream cannot be asked: tell caches to look again soon */
const STALE_MAX_AGE_S = 60;
/** the upstream statuses that mean "stay away": the source backs off and a stale copy is served instead */
const REFUSED_STATUS = new Set([403, 429, 503]);
const RATE_HEADER = /^x-rate-?limit-/i;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);
// An encoded slash, backslash, dot or NUL in a path, or a raw backslash anywhere: parsers disagree on what these mean,
// so a path that has one is refused rather than normalised.
const SMUGGLING = /%2f|%5c|%2e|%00|\\/i;
const SCRIPTABLE_TYPE = /html|xml|svg|xsl/i;
const API_ACCEPT = 'application/json, text/plain;q=0.9, */*;q=0.1';

/** path with a segment boundary: the prefix itself, or the prefix followed by '/' (a prefix ending in '/' already is) */
function underPrefix(pathname: string, prefix: string): boolean {
  if (pathname === prefix) return true;
  return prefix.endsWith('/') ? pathname.startsWith(prefix) : pathname.startsWith(prefix + '/');
}

/** the raw path part (before ? and #) of an absolute URL string */
function rawPath(raw: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(raw);
  return m ? m[1] : raw;
}

export function matchAllowed(rawUrl: string, method: string): (AllowEntry & { href: string }) | null {
  if (rawUrl.includes('\\') || SMUGGLING.test(rawPath(rawUrl))) return null;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (SMUGGLING.test(u.pathname)) return null;
  for (const e of ALLOW_LIST) {
    if (u.origin === e.origin && underPrefix(u.pathname, e.pathPrefix) && e.methods.includes(method)) {
      return { ...e, href: u.href };
    }
  }
  return null;
}

function json(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

type ResponseBody = ConstructorParameters<typeof Response>[0];

class TooLarge extends Error {}

/** Wraps a body so it errors once more than `max` bytes pass through (the upstream may lie about or omit its length). */
function capStream(body: ReadableStream<Uint8Array>, max: number, done: () => void): ReadableStream<Uint8Array> {
  let n = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        n += chunk.byteLength;
        if (n > max) {
          ctl.error(new TooLarge('response too large'));
          return;
        }
        ctl.enqueue(chunk);
      },
      flush: done,
    }),
  );
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const lenHeader = Number(res.headers.get('content-length'));
  if (lenHeader > max) throw new TooLarge('response too large');
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new TooLarge('response too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** a type a browser would render or script on the app's origin becomes plain text */
function safeContentType(v: string): string {
  return SCRIPTABLE_TYPE.test(v.split(';')[0]) ? 'text/plain; charset=utf-8' : v;
}

export function createRelay(opts: RelayOptions): (req: Request) => Promise<Response> {
  const base = (opts.base ?? '/relay').replace(/\/+$/, '');
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const budgetMs = opts.spacetrackBudgetMs ?? DEFAULT_SPACETRACK_BUDGET_MS;
  const now = opts.now ?? Date.now;
  const queueDeadlineMs = opts.queueDeadlineMs ?? 30_000;
  const governor = createGovernor(now, opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))));
  const cache = opts.cache === false ? undefined : (opts.cache ?? createMemoryCache({ now }));

  function originAllowed(origin: string | null): boolean {
    const allowed = opts.allowedOrigins;
    if (!allowed || !origin) return false;
    return allowed === '*' || allowed.includes(origin);
  }

  function corsHeaders(req: Request): Record<string, string> {
    const allowed = opts.allowedOrigins;
    const out: Record<string, string> = {};
    if (!allowed) return out;
    // a list answers differently per Origin, so caches must key on it even when this answer has no CORS headers
    if (allowed !== '*') out.vary = 'Origin';
    const origin = req.headers.get('origin');
    if (!origin) return out;
    if (allowed === '*') out['access-control-allow-origin'] = '*';
    else if (allowed.includes(origin)) out['access-control-allow-origin'] = origin;
    return out;
  }

  /** CORS plus the headers that keep a relayed body from being treated as a page of the app's own origin */
  function finish(res: Response, req: Request): Response {
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(corsHeaders(req))) headers.set(k, v);
    if (headers.has('access-control-allow-origin')) {
      const exposed: string[] = [];
      res.headers.forEach((_v, k) => {
        if (EXPOSED_RESPONSE_HEADERS.includes(k) || RATE_HEADER.test(k)) exposed.push(k);
      });
      if (exposed.length) headers.set('access-control-expose-headers', exposed.join(', '));
    }
    headers.set('x-content-type-options', 'nosniff');
    headers.set('content-security-policy', "default-src 'none'; sandbox");
    const ct = headers.get('content-type');
    if (ct) headers.set('content-type', safeContentType(ct));
    return new Response(NULL_BODY_STATUS.has(res.status) ? null : res.body, { status: res.status, statusText: res.statusText, headers });
  }

  /** one upstream call with a deadline; the client going away aborts it; `release` ends the timer once the body is done */
  async function call(
    url: string,
    init: RequestInit,
    parent?: AbortSignal,
    ms: number = timeoutMs,
  ): Promise<{ res: Response; release: () => void }> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.max(1, ms));
    const onParent = () => ctl.abort();
    if (parent?.aborted) ctl.abort();
    else parent?.addEventListener('abort', onParent, { once: true });
    const release = () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParent);
    };
    try {
      const res = await opts.fetch(url, { ...init, signal: ctl.signal, redirect: 'manual' });
      return { res, release };
    } catch (e) {
      release();
      throw e;
    }
  }

  function filteredResponse(up: Response, body: ResponseBody | null): Response {
    const headers = new Headers();
    up.headers.forEach((v, k) => {
      if (FORWARD_RESPONSE_HEADERS.includes(k) || RATE_HEADER.test(k)) headers.set(k, v);
    });
    // what passes through uncached (credentialed calls, Space-Track) is never stored or shared by a cache in between either
    headers.set('cache-control', 'no-store');
    // never forward set-cookie; content-encoding and content-length describe bytes the runtime already decoded
    return new Response(NULL_BODY_STATUS.has(up.status) ? null : body, { status: up.status, headers });
  }

  type Matched = AllowEntry & { href: string };
  type Upstream = { ok: true; up: Response; release: () => void; entry: Matched } | { ok: false; res: Response };

  /** One upstream call, redirects followed (each hop re-checked against the allow-list). `accept` says whether a redirect may land on a given entry. */
  async function fetchUpstream(
    first: Matched, method: string, body: Uint8Array | null, sent: Headers, clientAuth: [string, string][], signal: AbortSignal | undefined,
    accept: (e: Matched) => boolean = () => true,
  ): Promise<Upstream> {
    let entry = first;
    let current = entry.href;
    let curMethod = method;
    let curBody = body;
    for (let hop = 0; ; hop++) {
      const headers = new Headers(sent);
      if (entry.auth) for (const [k, v] of clientAuth) headers.set(k, v);
      let r: { res: Response; release: () => void };
      try {
        r = await call(current, { method: curMethod, headers, body: curBody as RequestInit['body'] }, signal);
      } catch (e) {
        const timedOut = e instanceof Error && e.name === 'AbortError';
        return { ok: false, res: timedOut ? json(504, 'upstream timed out') : json(502, 'upstream unreachable') };
      }
      const up = r.res;
      if (REDIRECT_STATUS.has(up.status)) {
        r.release();
        await up.body?.cancel().catch(() => {});
        const loc = up.headers.get('location');
        if (!loc || hop >= MAX_REDIRECTS) return { ok: false, res: json(502, 'bad upstream redirect') };
        let next: string;
        try {
          next = new URL(loc, current).href;
        } catch {
          return { ok: false, res: json(502, 'bad upstream redirect') };
        }
        if (up.status === 303 || ((up.status === 301 || up.status === 302) && curMethod === 'POST')) {
          curMethod = curMethod === 'HEAD' ? 'HEAD' : 'GET';
          curBody = null;
          sent.delete('content-type');
        }
        const nextEntry = matchAllowed(next, curMethod);
        if (!nextEntry || !accept(nextEntry)) return { ok: false, res: json(403, 'redirect target not allowed') };
        entry = nextEntry;
        current = nextEntry.href;
        continue;
      }
      const len = Number(up.headers.get('content-length'));
      if (len > maxBytes) {
        r.release();
        await up.body?.cancel().catch(() => {});
        return { ok: false, res: json(502, 'upstream response too large') };
      }
      return { ok: true, up, release: r.release, entry };
    }
  }

  // ---- the cached sources -------------------------------------------------------------------------------------------------

  /** What one upstream call came to, shared by every request that waited for it. */
  interface Outcome {
    status: number;
    contentType?: string;
    retryAfter?: string;
    body: Uint8Array;
    /** a complete 200 answer that passed the source's validity check: it is in the cache now */
    stored?: CachedAnswer;
    /** the upstream could not give an answer worth keeping (refused, failed, or a 200 with an error body) */
    failed: boolean;
  }

  const flights = new Map<string, Promise<Outcome>>();
  /** keys whose answer is too large to keep (until when): asking again would cost an upstream call every time */
  const tooLarge = new Map<string, number>();
  /** keys the upstream refused as a repeat download (until when), see `CachePolicy.repeat` */
  const repeats = new Map<string, number>();

  const retryAfterOf = (ms: number): string => String(Math.max(1, Math.ceil(ms / 1000)));

  /** A Retry-After (seconds or an HTTP date) as ms, at most 6 h; nonsense (not a number or date, zero, negative) is ignored. */
  function retryAfterMs(v: string | null | undefined): number | undefined {
    const s = v?.trim();
    if (!s) return undefined;
    const ms = /^\d{1,9}$/.test(s) ? Number(s) * 1000 : Date.parse(s) - now();
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_BACKOFF_MS) : undefined;
  }

  /** fresh by the clock; an entry from "the future" (the clock went back) is not trusted as fresh */
  const isFreshEntry = (e: CachedAnswer, policy: CachePolicy): boolean => {
    const t = now();
    return e.freshUntil > t && e.freshUntil - t <= policy.ttlMs;
  };

  /** a cached answer as a response; `Age` says how old the data is, `max-age` how long a cache in front may keep it */
  function served(e: CachedAnswer, policy: CachePolicy, head: boolean): Response {
    const t = now();
    const headers = new Headers({
      'content-type': e.contentType,
      age: String(Math.max(0, Math.floor((t - e.storedAt) / 1000))),
      'cache-control': `public, max-age=${isFreshEntry(e, policy) ? Math.max(0, Math.ceil((e.freshUntil - t) / 1000)) : STALE_MAX_AGE_S}`,
    });
    return new Response(head ? null : e.body as ResponseBody, { status: 200, headers });
  }

  function outcomeResponse(o: Outcome, head: boolean): Response {
    const headers = new Headers({ 'cache-control': 'no-store' });
    if (o.contentType) headers.set('content-type', o.contentType);
    if (o.retryAfter) headers.set('retry-after', o.retryAfter);
    return new Response(head || NULL_BODY_STATUS.has(o.status) ? null : (o.body as ResponseBody), { status: o.status, headers });
  }

  function refusal(status: 409 | 429 | 503, error: string, waitMs: number): Response {
    const res = json(status, error);
    res.headers.set('retry-after', retryAfterOf(waitMs));
    return res;
  }

  const repeatRefusal = (waitMs: number): Response => refusal(409, 'already downloaded, no newer data yet', waitMs);

  const errorOutcome = async (res: Response): Promise<Outcome> => ({ status: res.status, contentType: 'application/json', retryAfter: res.headers.get('retry-after') ?? undefined, body: new Uint8Array(await res.arrayBuffer()), failed: true });

  /** The one upstream call for a key: runs under the source's concurrency and spacing, never aborted by a client, fills the cache. */
  async function upstreamOnce(
    policy: CachePolicy, first: Matched, method: string, sent: Headers, key: string, store: boolean,
  ): Promise<Outcome> {
    return governor.run(policy, async (): Promise<Outcome> => {
      const r = await fetchUpstream(first, method, null, sent, [], undefined, (e) => e.cache?.source === policy.source);
      if (!r.ok) return errorOutcome(r.res);
      const { up } = r;
      try {
        let data: Uint8Array;
        try {
          data = method === 'HEAD' ? new Uint8Array(0) : await readCapped(up, Math.min(policy.maxBytes, maxBytes));
        } catch (e) {
          if (e instanceof TooLarge) tooLarge.set(key, now() + policy.ttlMs);
          return errorOutcome(e instanceof TooLarge ? json(502, 'upstream response too large') : json(502, 'upstream unreachable'));
        }
        const contentType = up.headers.get('content-type') ?? undefined;
        const out: Outcome = { status: up.status, contentType, body: data, failed: up.status !== 200 };
        const ra = retryAfterMs(up.headers.get('retry-after'));
        if (ra !== undefined) out.retryAfter = retryAfterOf(ra);
        if (policy.repeat?.(up.status, data)) {
          repeats.set(key, now() + policy.backoffFloorMs);
          return errorOutcome(repeatRefusal(policy.backoffFloorMs));
        }
        if (REFUSED_STATUS.has(up.status)) {
          const wait = Math.min(Math.max(policy.backoffFloorMs, ra ?? 0), MAX_BACKOFF_MS);
          governor.backOff(policy, wait);
          out.retryAfter = retryAfterOf(wait);
        } else if (up.status === 200 && method !== 'HEAD' && !policy.valid(data)) {
          out.failed = true;
        } else if (up.status === 200 && store && !out.failed) {
          const t = now();
          const entry: CachedAnswer = { status: 200, contentType: contentType ?? 'application/octet-stream', body: data, storedAt: t, freshUntil: t + policy.ttlMs };
          let kept: boolean | undefined; // undefined: the cache failed (not a size matter)
          try {
            kept = await cache!.put(key, entry, policy.keepMs);
          } catch {
            /* a cache that cannot store only costs an upstream call next time */
          }
          if (kept) out.stored = entry;
          else if (kept === false) tooLarge.set(key, now() + policy.ttlMs); // refused (too large for this cache): not claimed as stored, not asked again for an hour
        }
        return out;
      } finally {
        up.body?.cancel().catch(() => {});
        r.release();
      }
    });
  }

  const LATE = Symbol('late');

  async function cached(req: Request, entry: Matched, policy: CachePolicy, canon: string, sent: Headers): Promise<Response> {
    const head = req.method === 'HEAD';
    const key = `GET ${canon}`;
    let hit: CachedAnswer | undefined;
    try {
      hit = await cache?.get(key);
    } catch {
      hit = undefined;
    }
    if (hit && isFreshEntry(hit, policy)) return served(hit, policy, head);

    // from here on only the stale copy (if any) can stand in for the upstream
    const fallback = (o: Outcome | undefined, refusedBy?: Response): Response => {
      if (hit) return served(hit, policy, head);
      return o ? outcomeResponse(o, head) : refusedBy!;
    };

    const until = tooLarge.get(key);
    if (until !== undefined) {
      if (until > now()) return fallback(undefined, json(502, 'upstream response too large'));
      tooLarge.delete(key);
    }

    const heldUntil = repeats.get(key);
    if (heldUntil !== undefined) {
      const wait = heldUntil - now();
      if (wait > 0 && wait <= policy.backoffFloorMs) return fallback(undefined, repeatRefusal(wait));
      repeats.delete(key);
    }

    // a HEAD that finds no fresh GET answer is one cheap upstream call of its own (it fills nothing)
    const flightKey = head ? `HEAD ${canon}` : key;
    let flight = flights.get(flightKey);
    if (!flight) {
      const adm = governor.admit(policy, !!hit);
      if (!adm.ok) {
        return fallback(undefined, adm.reason === 'budget' ? refusal(429, 'relay hourly budget for this source is used up', adm.retryAfterMs) : refusal(503, 'upstream is backing off', adm.retryAfterMs));
      }
      const started = upstreamOnce(policy, entry, head ? 'HEAD' : req.method, sent, key, !head).finally(() => flights.delete(flightKey));
      started.catch(() => {}); // a caller that stopped waiting must not leave an unhandled rejection
      flights.set(flightKey, started);
      flight = started;
    }
    // a caller does not wait longer than the host allows one request: the call goes on and fills the cache for the next one
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof LATE>((resolve) => {
      timer = setTimeout(() => resolve(LATE), queueDeadlineMs);
    });
    let o: Outcome | typeof LATE;
    try {
      o = await Promise.race([flight, late]);
    } catch {
      return fallback(undefined, json(502, 'relay error'));
    } finally {
      clearTimeout(timer);
    }
    if (o === LATE) return fallback(undefined, refusal(503, 'upstream is slow, try again', Math.min(queueDeadlineMs, 30_000)));
    if (o.stored) return served(o.stored, policy, head);
    if (head && o.status === 200) return outcomeResponse(o, true);
    return fallback(o);
  }

  async function generic(req: Request, url: URL): Promise<Response> {
    const target = url.searchParams.get('url');
    if (!target) return json(400, 'missing url parameter');
    const method = req.method;
    const entry = matchAllowed(target, method);
    if (!entry) return json(403, 'upstream not allowed');

    const caching = entry.cache && cache ? entry.cache : undefined;
    let canon: string | null = null;
    if (caching) {
      // a credential is for the one upstream that takes it: the shared sources never see it and never answer from, or fill, the cache with it
      if (req.headers.has('authorization')) return json(400, 'credentials are not accepted for this upstream');
      // only the requests the app really makes: a made-up URL must not spend the shared budget or earn the relay a block
      canon = caching.shape(new URL(entry.href), now());
      if (!canon) return json(403, 'request not allowed');
    }

    let body: Uint8Array | null = null;
    if (method === 'POST') {
      try {
        body = await readCapped(new Response(req.body), MAX_REQUEST_BYTES);
      } catch (e) {
        return e instanceof TooLarge ? json(413, 'request body too large') : json(400, 'bad request body');
      }
    }

    const sent = new Headers({ 'user-agent': ua });
    if (caching) {
      // the answer depends on the key alone: a fixed accept, nothing from the client
      sent.set('accept', API_ACCEPT);
      return cached(req, entry, caching, canon!, sent);
    }
    for (const h of FORWARD_REQUEST_HEADERS) {
      const v = req.headers.get(h);
      if (v) sent.set(h, v);
    }
    // a client that asks for a page gets the API type instead; the answer is also made inert in finish()
    const accept = req.headers.get('accept');
    sent.set('accept', accept && !/html/i.test(accept) ? accept : API_ACCEPT);

    const clientAuth: [string, string][] = [];
    for (const h of DISCOS_ONLY_HEADERS) {
      const v = req.headers.get(h);
      if (v) clientAuth.push([h, v]);
    }
    const r = await fetchUpstream(entry, method, body, sent, clientAuth, req.signal);
    if (!r.ok) return r.res;
    const out = r.up.body && method !== 'HEAD' ? capStream(r.up.body, maxBytes, r.release) : null;
    if (!out) r.release();
    return filteredResponse(r.up, out);
  }

  /** a browser POST from another site must be one the operator allowed; a same-origin page or a plain client passes */
  function spacetrackCallerOk(req: Request): boolean {
    const origin = req.headers.get('origin');
    if (origin) {
      if (originAllowed(origin)) return true;
      const host = req.headers.get('host') ?? new URL(req.url).host;
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    }
    const site = req.headers.get('sec-fetch-site');
    return !site || site === 'same-origin' || site === 'none';
  }

  async function spacetrack(req: Request): Promise<Response> {
    if (req.method !== 'POST') return json(405, 'method not allowed');
    if (!spacetrackCallerOk(req)) return json(403, 'origin not allowed');
    if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) return json(415, 'content-type must be application/json');
    let parsed: { identity?: unknown; password?: unknown; query?: unknown };
    try {
      parsed = JSON.parse(new TextDecoder().decode(await readCapped(new Response(req.body), 16 * 1024)));
    } catch (e) {
      return e instanceof TooLarge ? json(413, 'request body too large') : json(400, 'bad request');
    }
    const { identity, password, query } = parsed ?? {};
    if (typeof identity !== 'string' || typeof password !== 'string' || typeof query !== 'string' || !identity || !password) {
      return json(400, 'bad request');
    }
    if (!query.startsWith(SPACETRACK_QUERY_PREFIX)) return json(403, 'query not allowed');
    // the path part must have no encoded or backslash tricks and no dot segments; the query string is the caller's
    if (query.includes('\\') || SMUGGLING.test(rawPath(SPACETRACK_ORIGIN + query)) || /(^|\/)\.\.?(\/|$)/.test(query.split('?')[0])) {
      return json(403, 'query not allowed');
    }
    let queryUrl: URL;
    try {
      queryUrl = new URL(SPACETRACK_ORIGIN + query);
    } catch {
      return json(400, 'bad request');
    }
    if (queryUrl.origin !== SPACETRACK_ORIGIN || !queryUrl.pathname.startsWith(SPACETRACK_QUERY_PREFIX) || SMUGGLING.test(queryUrl.pathname)) {
      return json(403, 'query not allowed');
    }

    const common = { 'user-agent': ua };
    const deadline = Date.now() + budgetMs;
    // login and query share what is left after the logout's own slice
    const left = () => Math.min(timeoutMs, deadline - LOGOUT_TIMEOUT_MS - Date.now());
    let cookie = '';
    let stage: 'login' | 'query' = 'login';
    try {
      const login = await call(
        `${SPACETRACK_ORIGIN}/ajaxauth/login`,
        { method: 'POST', headers: { ...common, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ identity, password }).toString() },
        req.signal,
        left(),
      );
      const setCookies =
        typeof login.res.headers.getSetCookie === 'function'
          ? login.res.headers.getSetCookie()
          : (login.res.headers.get('set-cookie') ?? '').split(/,(?=\s*[^;,=\s]+=)/);
      // the cookie is taken before the body is read, so a failing read still gets its logout in the finally below
      cookie = setCookies
        .map((c) => c.split(';')[0].trim())
        .filter(Boolean)
        .join('; ');
      let loginBody = '';
      try {
        loginBody = new TextDecoder().decode(await readCapped(login.res, 64 * 1024));
      } finally {
        login.release();
      }
      // a wrong login answers 200 with {"Login":"Failed"} and no session cookie
      if (login.res.status !== 200) return json(502, 'upstream failure', { stage: 'login' });
      // wrong credentials are the caller's to fix, so they are 401 and not an outage
      if (!cookie || /"Login"\s*:\s*"Failed"/i.test(loginBody)) return json(401, 'login failed', { stage: 'login' });
      stage = 'query';

      const q = await call(queryUrl.href, { method: 'GET', headers: { ...common, cookie, accept: 'application/json' } }, req.signal, left());
      let data: Uint8Array;
      try {
        data = await readCapped(q.res, maxBytes);
      } finally {
        q.release();
      }
      return filteredResponse(q.res, data.byteLength ? (data as unknown as ResponseBody) : null);
    } catch (e) {
      if (e instanceof TooLarge) return json(502, 'upstream response too large', { stage });
      const timedOut = e instanceof Error && e.name === 'AbortError';
      return json(timedOut ? 504 : 502, timedOut ? 'upstream timed out' : 'upstream unreachable', { stage });
    } finally {
      if (cookie) {
        try {
          // a client that left must not stop the logout, so no parent signal here
          const out = await call(`${SPACETRACK_ORIGIN}/ajaxauth/logout`, { method: 'GET', headers: { ...common, cookie } }, undefined, Math.min(LOGOUT_TIMEOUT_MS, Math.max(500, deadline - Date.now())));
          await out.res.body?.cancel().catch(() => {});
          out.release();
        } catch {
          /* the session expires by itself; nothing to report */
        }
      }
    }
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    const sub = path === base ? '' : path.startsWith(base + '/') ? path.slice(base.length) : null;
    if (sub === null) return json(404, 'not found');

    if (req.method === 'OPTIONS') {
      const headers = new Headers({ allow: 'GET, HEAD, POST, OPTIONS' });
      if (originAllowed(req.headers.get('origin'))) {
        headers.set('access-control-allow-methods', 'GET, HEAD, POST, OPTIONS');
        headers.set('access-control-allow-headers', 'accept, content-type, authorization, discosweb-apiversion');
        headers.set('access-control-max-age', '86400');
      }
      return new Response(null, { status: 204, headers });
    }

    try {
      if (sub === '') {
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') return json(405, 'method not allowed');
        return await generic(req, url);
      }
      if (sub === '/spacetrack') return await spacetrack(req);
      return json(404, 'not found');
    } catch {
      return json(502, 'relay error');
    }
  }

  // every answer, errors included, carries the CORS and safety headers
  return async (req) => finish(await route(req), req);
}
