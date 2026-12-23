// The relay: answers for the upstreams that send no CORS headers.
//
// A pure Web-standard `(req: Request) => Promise<Response>` with an injected `fetch` and an injected `RelayReader`, so the same code runs under Node 24
// (src/node.ts), the Vite dev server, Cloudflare Workers, Deno and Vercel edge. Two kinds of upstream (docs/reference.md, "Standard: where data is fetched"):
//  - Shared sources (CelesTrak, Horizons, MMGIS, MAST): this file only reads what the collector (collector.ts) stored on its own schedule. Whatever a
//    visitor sends, no request to these hosts is made and nothing about the schedule changes; the reader has no way to do either.
//  - Credentialed ones (Space-Track, ESA DISCOS): the user's own account makes the request, so it is passed through, never kept or shared, and bounded
//    by guards.ts.
// The handler holds no keys and never logs: there is no console call in this file, and error texts never contain a request header, a request body or a
// credential.
//
// Contract (the browser engine codes to it):
//   GET|HEAD <base>?url=<encodeURIComponent(upstream URL)>        allow-listed; 409 with Retry-After: the relay itself has nothing to give yet (below)
//   POST <base>/spacetrack  {identity, password, query}           login, one query, logout, in one request
//   409 is always the relay's own word, with a Retry-After: a shared source's answer is not collected yet, or a limit of guards.ts is reached. A 429 is the
//   source's. So the engine can wait for the one and back off from the other.
//   OPTIONS                                                         CORS preflight

import { TooLarge, readCapped, retryAfterMs } from './bytes';
import { createAccounts, createRate, type Rate, type Refused } from './guards';
import { PLANS, isUseful, type Job, type SourceId } from './schedule';
import { celestrakShape, horizonsShape, mastShape, mmgisShape, type Shape } from './shapes';
import type { RelayReader, StoredAnswer } from './store';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RelayOptions {
  /** the fetch used for the credentialed upstreams (inject a fake in tests) */
  fetch: FetchLike;
  /** where the handler is mounted; the path after it picks the route */
  base?: string;
  /** Origins that may call the relay from another origin ('*' allows any). Unset: same-origin only, no CORS headers.
   *  An array is read on every request, so a host may fill it in after it knows its own address. */
  allowedOrigins?: string[] | '*';
  userAgent?: string;
  /** the collected answers of the shared sources; null: there is no store, every one of them is "not collected yet" */
  store: RelayReader | null;
  /** wall clock, injected by tests */
  now?: () => number;
  /** a clock that nobody can set (ms), for the limits of the credentialed upstreams */
  monotonic?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** total budget of one Space-Track request (login + query + logout) */
  spacetrackBudgetMs?: number;
}

/** Product and version; the operator's contact is added by the host (host.ts) when it is configured. */
export const DEFAULT_USER_AGENT = 'EyesInOrbit-relay/0.3';

// Per upstream call, covering the headers and the whole body. A large DISCOS page takes up to about 20 s; 45 s leaves room for a slow upstream yet stays under the 60 s limit that
// most fetch-handler hosts (edge functions, reverse proxies) put on one request.
export const DEFAULT_TIMEOUT_MS = 45_000;
// Space-Track makes three calls in one request, so they share one budget below the same 60 s host limit; the logout
// gets a short slice of its own so a slow logout can never push the answer past the budget.
export const DEFAULT_SPACETRACK_BUDGET_MS = 55_000;
export const LOGOUT_TIMEOUT_MS = 4_000;
// Cap on one upstream response. The largest legitimate answer is a Space-Track GP group
// (a few MB, up to ~25 MB for a very large group); 32 MiB covers that and stops a hostile or broken upstream from
// streaming an unbounded body through the host's memory and bandwidth.
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
// Redirect hops followed, each one re-checked against the allow-list.
export const MAX_REDIRECTS = 4;

interface AllowEntry {
  origin: string;
  pathPrefix: string;
  /** a shared source: answered from the store only. Without it the entry is credentialed: passed through with the client's Authorization header */
  shared?: { source: SourceId; shape: Shape };
}

// Exact scheme + host (no port), path prefix; GET and HEAD only.
export const ALLOW_LIST: readonly AllowEntry[] = [
  { origin: 'https://discosweb.esoc.esa.int', pathPrefix: '/api/' },
  { origin: 'https://ssd.jpl.nasa.gov', pathPrefix: '/api/horizons.api', shared: { source: 'horizons', shape: horizonsShape } },
  { origin: 'https://mast.stsci.edu', pathPrefix: '/api/v0/invoke', shared: { source: 'mast', shape: mastShape } },
  { origin: 'https://celestrak.org', pathPrefix: '/NORAD/elements/gp.php', shared: { source: 'celestrak', shape: celestrakShape } },
  // the Mars rover waypoint layers (surface-sites connector). curl sees `Access-Control-Allow-Origin: *`, but Edge on the dev machine reported no such header
  // for the same URL, so they go through the relay; the map tiles are images (CORS-clean in Edge, checked) and load directly
  { origin: 'https://mars.nasa.gov', pathPrefix: '/mmgis-maps/M20/Layers/json/', shared: { source: 'mmgis', shape: mmgisShape } },
  { origin: 'https://mars.nasa.gov', pathPrefix: '/mmgis-maps/MSL/Layers/json/', shared: { source: 'mmgis', shape: mmgisShape } },
];

const JOBS = new Map<string, Job>(Object.values(PLANS).flatMap((p) => p.jobs.map((j) => [j.key, j] as const)));

/** The published Space-Track limits are under 30 requests a minute and 300 an hour (https://www.space-track.org/documentation); login, query and logout all count. */
export const SPACETRACK_LIMIT = { perMinute: 20, perHour: 200 };
/** ESA publishes no number: our choice, for all visitors together */
export const DISCOS_LIMIT = { perMinute: 10, perHour: 200 };
/** a 429 without a usable Retry-After */
const DEFAULT_HOLD_MS = 5 * 60_000;
const MAX_HOLD_MS = 24 * 3_600_000;

/** how long a browser (or a cache in front) keeps a collected answer: until the next refresh, within these */
const MIN_MAX_AGE_MS = 60_000;
const MAX_MAX_AGE_MS = 3_600_000;
/** Retry-After when nobody is collecting: the engine asks for the four CelesTrak groups each time, so this leaves it under its 15 requests an hour */
const NOBODY_COLLECTS_MS = 20 * 60_000;
const CHUNK_BYTES = 64 * 1024;

const SPACETRACK_ORIGIN = 'https://www.space-track.org';
// the only class the app asks for (connectors/spacetrack.ts); at most once an hour for one account, by Space-Track's own rule
const SPACETRACK_QUERY_PREFIX = '/basicspacedata/query/class/gp/';

// DISCOS refuses a request without its API version
const DISCOS_HEADERS = ['authorization', 'discosweb-api-version'];
const FORWARD_RESPONSE_HEADERS = ['content-type', 'last-modified', 'retry-after'];
// what a browser on another origin may read: the forwarded ones, our cache headers and the rate-limit headers
const EXPOSED_RESPONSE_HEADERS = [...FORWARD_RESPONSE_HEADERS, 'cache-control', 'age'];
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
    if (u.origin === e.origin && underPrefix(u.pathname, e.pathPrefix) && (method === 'GET' || method === 'HEAD')) {
      return { ...e, href: u.href };
    }
  }
  return null;
}

/** the path with its percent escapes resolved; escapes that are not valid text give a path no check accepts */
function decodedPath(u: URL): string {
  try {
    return decodeURIComponent(u.pathname);
  } catch {
    return '';
  }
}

function json(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

type ResponseBody = ConstructorParameters<typeof Response>[0];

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

/** A body in small pieces of the one shared copy (`new Response(bytes)` would copy all of it for every client), handed out as fast as the client reads. */
function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (at < bytes.byteLength) ctl.enqueue(bytes.subarray(at, (at += CHUNK_BYTES)));
      if (at >= bytes.byteLength) ctl.close();
    },
  });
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
  const monotonic = opts.monotonic ?? (() => performance.now());
  const discosRate = createRate(DISCOS_LIMIT.perMinute, DISCOS_LIMIT.perHour, monotonic);
  const spacetrackRate = createRate(SPACETRACK_LIMIT.perMinute, SPACETRACK_LIMIT.perHour, monotonic);
  const accounts = createAccounts(monotonic);
  /** one copy in memory of each answer that was asked for; replaced when the store has a newer one (another process may collect) */
  const loaded = new Map<string, StoredAnswer>();

  function answerOf(key: string, storedAt: number): StoredAnswer | undefined {
    const have = loaded.get(key);
    if (have?.storedAt === storedAt) return have;
    const fresh = opts.store?.load(key);
    if (fresh) loaded.set(key, fresh);
    return fresh;
  }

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
    // an answer made with a credential is never stored or shared by a cache in between either
    headers.set('cache-control', 'no-store');
    // never forward set-cookie; content-encoding and content-length describe bytes the runtime already decoded
    return new Response(NULL_BODY_STATUS.has(up.status) ? null : body, { status: up.status, headers });
  }

  /** Our own limit, not the source's: 409 like every "not now" of the relay, so the engine waits for the Retry-After and does not take it for a block. */
  function tooMany(r: Refused, extra: Record<string, unknown> = {}): Response {
    const res = json(409, 'relay limit reached', extra);
    res.headers.set('retry-after', String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
    return res;
  }

  /** the upstream said "too many": nobody asks it again before the time it names */
  function heed(rate: Rate, up: Response): void {
    if (up.status === 429) rate.hold(retryAfterMs(up.headers.get('retry-after'), now(), MAX_HOLD_MS) ?? DEFAULT_HOLD_MS);
  }

  /** A shared source: what the collector stored, or 409 and when to ask again. Nothing else happens. */
  function shared(req: Request, source: SourceId, key: string): Response {
    const plan = PLANS[source];
    const t = now();
    let found: ReturnType<RelayReader['read']> = { nextAt: 0, leaseUntil: 0 };
    let storedAt: number | undefined;
    let type = '';
    let body: Uint8Array | undefined;
    try {
      if (opts.store) {
        found = opts.store.read(source, key);
        if (found.storedAt !== undefined && isUseful(JOBS.get(key), found.storedAt, t)) {
          // HEAD never loads the body
          const a = req.method === 'HEAD' ? undefined : answerOf(key, found.storedAt);
          if (req.method === 'HEAD' || a) {
            storedAt = a?.storedAt ?? found.storedAt;
            type = a?.contentType ?? found.contentType!;
            body = a?.body;
          }
        }
      }
    } catch {
      storedAt = undefined; // a store that cannot be read has no copy for now
    }
    const { nextAt, leaseUntil } = found;
    if (storedAt !== undefined) {
      const age = Math.floor(Math.max(0, t - storedAt) / 1000);
      // max-age counts from when the source answered, like Age: what is left of it is the time until the next refresh
      const left = Math.ceil(Math.min(Math.max(nextAt - t, MIN_MAX_AGE_MS), MAX_MAX_AGE_MS) / 1000);
      return new Response(req.method === 'HEAD' ? null : streamOf(body!), {
        status: 200, headers: { 'content-type': type, age: String(age), 'cache-control': `public, max-age=${age + left}` },
      });
    }
    // 409 and not 503 or 404: none of these sources answers it, so the engine can tell "the server has no copy yet" from a refusal or an outage of the
    // source by the status alone (a proxy may replace the body of a 5xx). At the first fill the wait is about the time that fill takes
    const fill = Math.max(MIN_MAX_AGE_MS, plan.jobs.length * plan.spacingMs);
    const wait = nextAt > t || leaseUntil > t ? Math.max(nextAt - t, fill) : NOBODY_COLLECTS_MS;
    const res = json(409, 'not collected yet');
    res.headers.set('retry-after', String(Math.ceil(Math.min(wait, MAX_MAX_AGE_MS) / 1000)));
    return res;
  }

  /** ESA DISCOS with the user's token. Redirects are followed inside the credentialed entries only, and each hop is one request of the limit. */
  async function passThrough(req: Request, first: string): Promise<Response> {
    if (!req.headers.has('authorization')) return json(401, 'this upstream needs a token');
    const headers = new Headers({ 'user-agent': ua });
    for (const h of DISCOS_HEADERS) {
      const v = req.headers.get(h);
      if (v) headers.set(h, v);
    }
    // a client that asks for a page gets the API type instead; the answer is also made inert in finish()
    const accept = req.headers.get('accept');
    headers.set('accept', accept && !/html/i.test(accept) ? accept : API_ACCEPT);
    let current = first;
    for (let hop = 0; ; hop++) {
      const full = discosRate.reserve(1);
      if (full) return tooMany(full);
      discosRate.send();
      let r: { res: Response; release: () => void };
      try {
        r = await call(current, { method: req.method, headers }, req.signal);
      } catch (e) {
        const timedOut = e instanceof Error && e.name === 'AbortError';
        return timedOut ? json(504, 'upstream timed out') : json(502, 'upstream unreachable');
      }
      const up = r.res;
      heed(discosRate, up);
      if (REDIRECT_STATUS.has(up.status)) {
        r.release();
        await up.body?.cancel().catch(() => {});
        const loc = up.headers.get('location');
        if (!loc || hop >= MAX_REDIRECTS) return json(502, 'bad upstream redirect');
        let next: string;
        try {
          next = new URL(loc, current).href;
        } catch {
          return json(502, 'bad upstream redirect');
        }
        const entry = matchAllowed(next, req.method);
        // never to a shared source: only the collector asks those
        if (!entry || entry.shared) return json(403, 'redirect target not allowed');
        current = entry.href;
        continue;
      }
      if (Number(up.headers.get('content-length')) > maxBytes) {
        r.release();
        await up.body?.cancel().catch(() => {});
        return json(502, 'upstream response too large');
      }
      const out = up.body && req.method !== 'HEAD' ? capStream(up.body, maxBytes, r.release) : null;
      if (!out) r.release();
      return filteredResponse(up, out);
    }
  }

  async function generic(req: Request, url: URL): Promise<Response> {
    const target = url.searchParams.get('url');
    if (!target) return json(400, 'missing url parameter');
    const entry = matchAllowed(target, req.method);
    if (!entry) return json(403, 'upstream not allowed');
    if (!entry.shared) return passThrough(req, entry.href);
    // a credential is for the one upstream that takes it
    if (req.headers.has('authorization')) return json(400, 'credentials are not accepted for this upstream');
    const key = entry.shared.shape(new URL(entry.href), now());
    return key ? shared(req, entry.shared.source, key) : json(403, 'request not allowed');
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
    // one class only: the path is name/value pairs, so a second `class` could name another
    if (decodedPath(queryUrl).toLowerCase().split('/').filter((p) => p === 'class').length !== 1) return json(403, 'query not allowed');

    const account = await accounts.keyOf(identity);
    const early = accounts.begin(account);
    if (early) return tooMany(early, { stage: 'login' });
    // login, query and logout are set aside together, so a session that was opened can always be closed inside the limit
    const full = spacetrackRate.reserve(3);
    if (full) {
      accounts.end(account, { loginFailed: false, queried: false });
      return tooMany(full, { stage: 'login' });
    }
    let unsent = 3;
    const send = (...a: Parameters<typeof call>): ReturnType<typeof call> => {
      unsent--;
      spacetrackRate.send();
      return call(...a);
    };

    const common = { 'user-agent': ua };
    const deadline = Date.now() + budgetMs;
    // login and query share what is left after the logout's own slice
    const left = () => Math.min(timeoutMs, deadline - LOGOUT_TIMEOUT_MS - Date.now());
    let cookie = '';
    let loggedIn = false;
    let stage: 'login' | 'query' = 'login';
    try {
      const login = await send(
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
      heed(spacetrackRate, login.res);
      // a wrong login answers 200 with {"Login":"Failed"} and no session cookie
      if (login.res.status !== 200) return json(502, 'upstream failure', { stage: 'login' });
      // wrong credentials are the caller's to fix, so they are 401 and not an outage
      if (!cookie || /"Login"\s*:\s*"Failed"/i.test(loginBody)) return json(401, 'login failed', { stage: 'login' });
      loggedIn = true;
      stage = 'query';

      const q = await send(queryUrl.href, { method: 'GET', headers: { ...common, cookie, accept: 'application/json' } }, req.signal, left());
      heed(spacetrackRate, q.res);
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
          const out = await send(`${SPACETRACK_ORIGIN}/ajaxauth/logout`, { method: 'GET', headers: { ...common, cookie } }, undefined, Math.min(LOGOUT_TIMEOUT_MS, Math.max(500, deadline - Date.now())));
          await out.res.body?.cancel().catch(() => {});
          out.release();
        } catch {
          /* the session expires by itself; nothing to report */
        }
      }
      spacetrackRate.release(unsent);
      // a login that brought no session counts as failed, whatever the reason
      accounts.end(account, { loginFailed: !loggedIn, queried: stage === 'query' });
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
        headers.set('access-control-allow-headers', 'accept, content-type, authorization, discosweb-api-version');
        headers.set('access-control-max-age', '86400');
      }
      return new Response(null, { status: 204, headers });
    }

    try {
      if (sub === '') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, 'method not allowed');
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
