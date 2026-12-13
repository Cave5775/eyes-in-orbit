// Per-source limits of the relay's own upstream calls, counted across all visitors: an hourly budget, a small concurrency and
// spacing, and a back-off after the upstream refused. In memory and per relay instance (an edge host with several isolates
// gets a budget per isolate: choose the numbers with that in mind).

export const HOUR_MS = 3_600_000;

export interface SourceLimits {
  /** one id per upstream service (several allow-list entries may share it) */
  source: string;
  /** upstream calls per rolling hour, all visitors together */
  budgetPerHour: number;
  /** upstream calls in flight at once */
  concurrency: number;
  /** minimum gap between two call starts (ms) */
  spacingMs: number;
  /** after the upstream answered 403/429/503 no call for this long, or its Retry-After when that is longer (ms) */
  backoffFloorMs: number;
  /** of the hourly budget, this many calls are kept for URLs that are already in the cache (a refresh of a known one), so new URLs cannot starve them (default a quarter) */
  reservePerHour?: number;
}

/** no back-off lasts longer than this, whatever the upstream or a clock jump says */
export const MAX_BACKOFF_MS = 6 * HOUR_MS;

export type Admission = { ok: true } | { ok: false; reason: 'budget' | 'backoff'; retryAfterMs: number };

interface State {
  stamps: number[];
  blockedUntil: number;
  active: number;
  lastStart: number;
  waiting: Array<() => void>;
  timer: boolean;
}

export interface Governor {
  /** reserves one call of the budget, or says when asking again can work; `known`: the URL is in the cache (fresh-expired or stale), so it may use the reserved part too */
  admit(limits: SourceLimits, known: boolean): Admission;
  /** runs `fn` once a concurrency slot and the spacing gap allow */
  run<T>(limits: SourceLimits, fn: () => Promise<T>): Promise<T>;
  /** the upstream refused: no calls for `ms` */
  backOff(limits: SourceLimits, ms: number): void;
}

export function createGovernor(now: () => number, sleep: (ms: number) => Promise<void>): Governor {
  const states = new Map<string, State>();
  const stateOf = (id: string): State => {
    let s = states.get(id);
    if (!s) {
      s = { stamps: [], blockedUntil: 0, active: 0, lastStart: -Infinity, waiting: [], timer: false };
      states.set(id, s);
    }
    return s;
  };

  function pump(s: State, l: SourceLimits): void {
    while (s.waiting.length && s.active < l.concurrency) {
      const gap = s.lastStart + l.spacingMs - now();
      if (gap > 0) {
        if (!s.timer) {
          s.timer = true;
          void sleep(gap).then(() => {
            s.timer = false;
            pump(s, l);
          });
        }
        return;
      }
      s.active++;
      s.lastStart = now();
      s.waiting.shift()!();
    }
  }

  return {
    admit(l, known) {
      const s = stateOf(l.source);
      const t = now();
      // the clock went back: nothing recorded in its "future" counts, or the budget would stay used up for as long as the jump
      if (s.blockedUntil > t + MAX_BACKOFF_MS) s.blockedUntil = t + MAX_BACKOFF_MS;
      if (s.stamps.length && s.stamps[s.stamps.length - 1] > t) s.stamps = s.stamps.filter((x) => x <= t);
      if (s.lastStart > t) s.lastStart = t;
      if (s.blockedUntil > t) return { ok: false, reason: 'backoff', retryAfterMs: s.blockedUntil - t };
      while (s.stamps.length && s.stamps[0] <= t - HOUR_MS) s.stamps.shift();
      const reserve = l.reservePerHour ?? Math.ceil(l.budgetPerHour / 4);
      const cap = known ? l.budgetPerHour : Math.max(0, l.budgetPerHour - reserve);
      if (s.stamps.length >= cap) {
        const oldest = s.stamps[Math.max(0, s.stamps.length - cap)] ?? t;
        return { ok: false, reason: 'budget', retryAfterMs: Math.max(1000, oldest + HOUR_MS - t) };
      }
      s.stamps.push(t);
      return { ok: true };
    },
    async run(l, fn) {
      const s = stateOf(l.source);
      await new Promise<void>((resolve) => {
        s.waiting.push(resolve);
        pump(s, l);
      });
      try {
        return await fn();
      } finally {
        s.active--;
        pump(s, l);
      }
    },
    backOff(l, ms) {
      const s = stateOf(l.source);
      s.blockedUntil = Math.max(s.blockedUntil, now() + Math.min(ms, MAX_BACKOFF_MS));
    },
  };
}
