// Limits on the calls made with a user's own account (Space-Track, ESA DISCOS). Those cannot be collected ahead or shared, so a visitor's request does
// cause them; these guards bound what leaves this server whatever visitors send. In memory: a restart or a second instance starts at zero.
// Runtime-neutral, and on a clock nobody can set.

const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

/** A limit was reached: nothing is sent, the caller answers 429 with this Retry-After. */
export interface Refused {
  retryAfterMs: number;
}

/** Requests to one upstream, all visitors together. */
export interface Rate {
  /** sets `n` requests aside, all or none */
  reserve(n: number): Refused | null;
  /** one of the reserved requests is sent now */
  send(): void;
  /** `n` reserved requests are not needed */
  release(n: number): void;
  /** the upstream asked to be left alone */
  hold(ms: number): void;
}

export function createRate(perMinute: number, perHour: number, clock: () => number): Rate {
  let sent: number[] = [];
  let reserved = 0;
  let heldUntil = -Infinity;
  /** ms until `n` more fit under `cap` per `windowMs`; a reserved request counts as sent */
  const wait = (n: number, cap: number, windowMs: number, t: number): number => {
    const inWindow = sent.filter((x) => x > t - windowMs);
    const over = inWindow.length + reserved + n - cap;
    if (over <= 0) return 0;
    // when reserved requests are in the way too, no time is known: a window from now is enough
    return over <= inWindow.length ? inWindow[over - 1] + windowMs - t : windowMs;
  };
  return {
    reserve(n) {
      const t = clock();
      sent = sent.filter((x) => x > t - HOUR_MS);
      const ms = Math.max(heldUntil - t, wait(n, perMinute, MINUTE_MS, t), wait(n, perHour, HOUR_MS, t));
      if (ms > 0) return { retryAfterMs: ms };
      reserved += n;
      return null;
    },
    send() {
      reserved--;
      sent.push(clock());
    },
    release(n) {
      reserved -= n;
    },
    hold(ms) {
      heldUntil = Math.max(heldUntil, clock() + ms);
    },
  };
}

/** What one account may do: one GP query an hour, three logins an hour that do not succeed, one request at a time. */
export interface Accounts {
  /** the key of an account; only this leaves the function, and it means nothing outside this process */
  keyOf(identity: string): Promise<string>;
  /** `null`: go ahead, and call `end` afterwards */
  begin(key: string): Refused | null;
  end(key: string, what: { loginFailed: boolean; queried: boolean }): void;
}

export const QUERIES_PER_HOUR = 1;
export const FAILED_LOGINS_PER_HOUR = 3;

export function createAccounts(clock: () => number): Accounts {
  const secret = crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  secret.catch(() => {}); // reported by the call that needs it
  const accounts = new Map<string, { busy: boolean; queries: number[]; failures: number[] }>();
  return {
    async keyOf(identity) {
      // the same account written another way is the same account
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await secret, new TextEncoder().encode(identity.trim().toLowerCase())));
      return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
    },
    begin(key) {
      const t = clock();
      for (const [k, a] of accounts) {
        a.queries = a.queries.filter((x) => x > t - HOUR_MS);
        a.failures = a.failures.filter((x) => x > t - HOUR_MS);
        if (!a.busy && !a.queries.length && !a.failures.length) accounts.delete(k);
      }
      const a = accounts.get(key) ?? { busy: false, queries: [], failures: [] };
      if (a.busy) return { retryAfterMs: MINUTE_MS };
      const free = Math.max(
        a.queries.length >= QUERIES_PER_HOUR ? a.queries[a.queries.length - QUERIES_PER_HOUR] + HOUR_MS : 0,
        a.failures.length >= FAILED_LOGINS_PER_HOUR ? a.failures[a.failures.length - FAILED_LOGINS_PER_HOUR] + HOUR_MS : 0,
      );
      if (free > t) return { retryAfterMs: free - t };
      a.busy = true;
      accounts.set(key, a);
      return null;
    },
    end(key, what) {
      const a = accounts.get(key);
      if (!a) return;
      a.busy = false;
      if (what.queried) a.queries.push(clock());
      if (what.loginFailed) a.failures.push(clock());
    },
  };
}
