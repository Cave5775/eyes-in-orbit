import { recordBackoff } from './backoff-log';
import { inProcessLock, type WithLock } from './net/lock';
import type { KvStore } from './store';

/** The lock `recordFailure` and `clearBackoff` use when none is passed (this realm only; the engine passes Web Locks). */
const defaultLock = inProcessLock();

/**
 * Persistent per-source retry gate. CelesTrak answers HTTP 403 to clients that re-download unchanged data, so a
 * failed source must stay quiet across restarts too: the "not before" time lives in the persistent store, not in memory.
 */
export interface Backoff {
  failures: number;
  /** ms since epoch; no network request to the source before this */
  notBefore: number;
  message?: string;
}

const BLOCKED_BASE_MS = 3 * 3600_000;
const TRANSIENT_BASE_MS = 30 * 60_000;
export const MAX_BACKOFF_MS = 12 * 3600_000;

/**
 * The host is not reachable at all: TCP connect timeout or reset (error cause codes, kept in the message by `http.ts`; browsers only ever say "Failed to fetch"), or something between it and us says so with HTTP 502 / 504 (by status alone: a proxy may replace the body).
 * From the app this looks the same as an IP-level block or a server outage. A run stops after the first one (no point
 * trying ten more groups), but the retry schedule stays short because an outage usually ends on its own.
 */
export const isConnectError = (message: string): boolean => /\b(UND_ERR_CONNECT_TIMEOUT|ECONNRESET|ETIMEDOUT)\b|\bHTTP 50[24]\b/.test(message);

/**
 * HTTP 403/429 means the source is rate-limiting this IP, and an unreachable host (connect timeout or reset) is
 * treated the same; anything else (total-request timeout, 5xx, bad JSON) is probably transient.
 */
export const isBlockError = (message: string): boolean => /\bHTTP (403|429)\b/.test(message) || isConnectError(message);

/**
 * The relay's 409, its own word and never the source's: its server has not collected this answer yet (it fills its store on its own schedule and no request
 * changes that), or its limit for a source reached with the user's own account is used up. Nothing refused us and nothing is broken: ask again when the
 * relay says, without counting a failure.
 */
export const isRelayWait = (message: string): boolean => /\bHTTP 409\b/.test(message);
export const NOT_COLLECTED_NOTE = 'the server has no copy yet';
export const RELAY_LIMIT_NOTE = 'the server allows no more requests to this source for now';
const relayWaitNote = (message: string): string => (/relay limit/.test(message) ? RELAY_LIMIT_NOTE : NOT_COLLECTED_NOTE);
const NOT_COLLECTED_MS = 10 * 60_000;
/** How long to wait after `isRelayWait`. */
export const relayWaitMs = (message: string, now = Date.now()): number => Math.min(retryAfterMs(message, now) || NOT_COLLECTED_MS, MAX_RETRY_AFTER_MS);

/** The longest `Retry-After` that is honoured beyond the normal cap (24 h). */
export const MAX_RETRY_AFTER_MS = 24 * 3600_000;

/**
 * `Retry-After` from a failure message (`http.ts` writes it as `retry-after=<value>` inside the brackets): a delay in
 * seconds or an HTTP date. Returns ms from `now`, or undefined when absent or unparsable.
 */
export function retryAfterMs(message: string, now = Date.now()): number | undefined {
  const raw = /retry-after=([^;\]]+)/i.exec(message)?.[1]?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(at - now, 0) : undefined;
}

/**
 * How long to leave a source alone after its `failures`-th consecutive failure.
 */
export function backoffMs(failures: number, blocked: boolean): number {
  const base = blocked ? BLOCKED_BASE_MS : TRANSIENT_BASE_MS;
  return Math.min(base * 2 ** (Math.max(failures, 1) - 1), MAX_BACKOFF_MS);
}

export const backoffKey = (source: string): string => `backoff:${source}`;

/**
 * Gates whose write failed (storage full or broken), kept for this tab: a gate must hold even when it cannot be saved, or a failing
 * store would let a blocked source be asked again at once. A kept gate wins over an older stored row.
 */
const unsaved = new Map<string, { gate: Backoff; at: number }>();

/** Save a gate; when the store refuses, keep it in memory and go on (never throws). */
export async function putGate(store: KvStore, source: string, gate: Backoff, ttlMs: number, now = Date.now()): Promise<void> {
  try {
    await store.put(backoffKey(source), gate, ttlMs, now);
    unsaved.delete(source);
  } catch {
    unsaved.set(source, { gate, at: now });
  }
}

/** The stored gate, whether or not it is still in force. */
export async function readBackoff(store: KvStore, source: string): Promise<Backoff | undefined> {
  const row = await store.get<Backoff>(backoffKey(source));
  const kept = unsaved.get(source);
  if (kept && (!row || row.fetchedAt <= kept.at)) return kept.gate;
  if (kept) unsaved.delete(source);
  return row?.value;
}

/** True while the gate is closed. */
export const isBackedOff = (b: Backoff | undefined, now = Date.now()): b is Backoff => !!b && b.notBefore > now;

/**
 * Count another failure and close the gate for `backoffMs`; returns the new state. The read-modify-write runs under
 * `withLock('eio:backoff:<source>')` so two tabs failing together count two failures, not one.
 */
export function recordFailure(store: KvStore, source: string, err: unknown, now = Date.now(), withLock: WithLock = defaultLock): Promise<Backoff> {
  return withLock(`eio:backoff:${source}`, () => countFailure(store, source, err, now));
}

async function countFailure(store: KvStore, source: string, err: unknown, now: number): Promise<Backoff> {
  const message = err instanceof Error ? err.message : String(err);
  const before = await readBackoff(store, source);
  if (isRelayWait(message)) {
    const wait = relayWaitMs(message, now);
    const gate: Backoff = { failures: before?.failures ?? 0, notBefore: now + wait, message: relayWaitNote(message) };
    await putGate(store, source, gate, MAX_BACKOFF_MS * 2, now);
    recordBackoff({ source, host: /https?:\/\/([^/\s:\]]+(?::\d+)?)/.exec(message)?.[1], origin: 'gate', waitMs: wait, until: gate.notBefore, reason: gate.message!, trigger: { status: 409 } }, now);
    return gate;
  }
  const failures = (before?.failures ?? 0) + 1;
  // never retry sooner than the source asked for (`Retry-After`), nor sooner than our own schedule
  // a dead host (connect error) may be an outage that ends within the hour, so it keeps the short schedule; only 403/429 wait hours
  const wait = Math.max(backoffMs(failures, isBlockError(message) && !isConnectError(message)), Math.min(retryAfterMs(message, now) ?? 0, MAX_RETRY_AFTER_MS));
  const next: Backoff = { failures, notBefore: now + wait, message };
  await putGate(store, source, next, MAX_BACKOFF_MS * 2, now);
  const status = /\bHTTP (\d{3})\b/.exec(message)?.[1];
  recordBackoff({
    source, host: /https?:\/\/([^/\s:\]]+(?::\d+)?)/.exec(message)?.[1], origin: 'gate', waitMs: wait, until: next.notBefore,
    reason: `${isBlockError(message) && !isConnectError(message) ? 'blocked' : 'transient'}, failure ${failures}`,
    trigger: { status: status ? Number(status) : undefined, retryAfter: /retry-after=([^;\]]+)/i.exec(message)?.[1]?.trim(), networkError: isConnectError(message) || undefined, failures, note: message.slice(0, 300) },
    previous: before ? { until: before.notBefore, failures: before.failures } : undefined,
  }, now);
  return next;
}

export async function clearBackoff(store: KvStore, source: string, withLock: WithLock = defaultLock): Promise<void> {
  unsaved.delete(source);
  await withLock(`eio:backoff:${source}`, () => store.delete(backoffKey(source)));
}
