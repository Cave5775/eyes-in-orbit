// The only code that asks the shared sources (CelesTrak, Horizons, MMGIS, MAST). It follows the table in schedule.ts and its own ledger in the store, and
// has no input from any visitor: it exports nothing a request handler could call to make, hasten or delay a request.
//
// The rules that keep it inside the sources' terms, also across restarts and several processes on one machine:
//  - Only the holder of the lease collects. A request is entered in the ledger, in the same transaction that checks the lease, the hold, the spacing and
//    the daily cap, BEFORE it is sent. A crash after that counts as a request made, and it is not repeated when the program starts again.
//  - A ledger that cannot be read or written means no request at all (fail closed). An outcome that cannot be written is kept and tried again, and its
//    source is not asked meanwhile.
//  - The clock may be set while the program runs, or be wrong when it starts. All waits are kept: see `followClock`.
import { TooLarge, readCapped, retryAfterMs } from './bytes';
import { DAY_MS, PLANS, type Job, type SourceId, type SourcePlan, type Verdict } from './schedule';
import type { LedgerTx, RelayStore, SourceRow } from './store';

/** one request, headers and body; nobody waits for it, so it may be slow */
export const REQUEST_TIMEOUT_MS = 60_000;
/** the holder renews at half of it; another process takes over after it */
export const LEASE_MS = 5 * 60_000;
const RENEW_MS = LEASE_MS / 2;
/** differences between the clocks below this are not a clock that was set; the spacing is this much longer to make up for it */
const CLOCK_SLACK_MS = 1000;
/** a source may ask for a longer pause than our own holds, up to this */
const MAX_RETRY_AFTER_MS = 7 * DAY_MS;
/** so many "not for this target" answers in a row are not about the targets */
const REFUSALS_ARE_A_FAILURE = 3;
/** an attempt whose outcome is unknown (the program ended in the middle) is repeated after the job's interval, but a weekly job after a day */
const INTERRUPTED_MAX_MS = DAY_MS;
const ACCEPT = 'application/json, text/plain;q=0.9, */*;q=0.1';

export interface CollectorOptions {
  store: RelayStore;
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  userAgent: string;
  /** one line per event worth knowing (a hold, a store that fails) */
  log?: (line: string) => void;
  /** names this process in the lease */
  owner?: string;
  plans?: readonly SourcePlan[];
  /** wall clock (ms since the epoch) */
  now?: () => number;
  /** a clock that nobody can set (ms) */
  monotonic?: () => number;
  /** runs `fn` once after `ms`; returns the cancel function */
  timer?: (fn: () => void, ms: number) => () => void;
  random?: () => number;
}

export interface Collector {
  start(): void;
  /** Sends nothing more, aborts what is in flight (it stays counted) and frees the lease. */
  stop(): void;
}

interface Claim {
  plan: SourcePlan;
  job: Job;
  id: string;
}

interface Outcome {
  verdict: Verdict;
  /** for the ledger and the log: what the source did ("answered 403") */
  what: string;
  retryAfterMs?: number;
  answer?: { contentType: string; body: Uint8Array };
}

const realTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  // waiting for the next request is no reason to keep a program alive
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
};

const FRESH_SOURCE: SourceRow = { heldUntil: 0, busyUntil: 0, claim: '', failures: 0, refusals: 0, error: null };

export function createCollector(opts: CollectorOptions): Collector {
  const { store } = opts;
  const now = () => Math.round((opts.now ?? Date.now)());
  const mono = opts.monotonic ?? (() => performance.now());
  const timer = opts.timer ?? realTimer;
  const random = opts.random ?? Math.random;
  const log = opts.log ?? (() => {});
  const owner = opts.owner ?? crypto.randomUUID();
  const plans = opts.plans ?? Object.values(PLANS);

  let running = false;
  let cancelTimer: (() => void) | undefined;
  let claims = 0;
  /** requests in flight, by source */
  const flights = new Map<SourceId, AbortController>();
  /** outcomes not yet in the ledger: their source is not asked before they are */
  const unsettled = new Map<SourceId, { claim: Claim; outcome: Outcome }>();
  /** both clocks at the same moment, to notice that the wall clock was set */
  let base = { wall: 0, mono: 0 };
  let storeFails = false;

  /** a small random delay, never less than `ms` */
  const jittered = (ms: number, share: number, most: number): number => Math.round(ms + random() * Math.min(ms * share, most));

  /**
   * The ledger holds wall-clock times. When the clock was set, all of them are moved with it, so what was left to wait is still left to wait:
   *  - back: the clock is behind the last time a collector wrote; found across restarts too
   *  - forward: the wall clock moved further than the clock nobody can set. Another holder may have moved the ledger already: then its last write is
   *    later than this process's own idea of the time. A computer that slept can look the same; the waits then only get longer.
   * A clock that is set forward while no collector runs cannot be told from time that passed.
   */
  function followClock(tx: LedgerTx, t: number, m: number): void {
    const seen = tx.seenAt();
    const expected = base.wall + (m - base.mono);
    let moved = 0;
    if (seen - t > CLOCK_SLACK_MS) moved = t - seen;
    else if (t - expected > CLOCK_SLACK_MS && seen <= expected + CLOCK_SLACK_MS) moved = Math.round(t - expected);
    if (moved) tx.shift(moved);
  }

  /** True when this process may collect; takes a lease that is free or expired. */
  function holdLease(tx: LedgerTx, t: number): boolean {
    const l = tx.lease();
    if (!l || l.owner === owner || l.expiresAt <= t) return true;
    // further away than any lease: the clock went back. The holder renews it anyway, and a dead one's ends in due time
    if (l.expiresAt > t + LEASE_MS) tx.setLease({ ...l, expiresAt: t + LEASE_MS });
    return false;
  }

  /** The next request of a source, entered in the ledger, or when to look again. */
  function claim(tx: LedgerTx, plan: SourcePlan, t: number): Claim | number {
    const s = tx.source(plan.id) ?? FRESH_SOURCE;
    const free = Math.max(s.heldUntil, s.busyUntil);
    if (free > t) return free;
    const recent = tx.attempts(plan.id, t - DAY_MS);
    if (recent.length >= plan.capPerDay) return recent[recent.length - plan.capPerDay] + DAY_MS + 1;
    const rows = tx.jobs(plan.id);
    // the one that has been due for longest; at the first fill the order of the table
    let job = plan.jobs[0];
    let due = Infinity;
    for (const j of plan.jobs) {
      const at = rows.get(j.key)?.nextAt ?? 0;
      if (at < due) [job, due] = [j, at];
    }
    if (due > t) return due;
    const id = `${owner} ${++claims}`;
    const row = rows.get(job.key);
    tx.dropAttempts(t - 2 * DAY_MS);
    tx.addAttempt(plan.id, job.key, t);
    tx.putJob(plan.id, job.key, { attemptAt: t, successAt: row?.successAt ?? 0, nextAt: Math.min(job.nextAt(t), t + INTERRUPTED_MAX_MS), failures: row?.failures ?? 0, error: 'the outcome is not known' });
    // until the outcome is written (or for good, if this process ends now) nobody else asks while this request may still be going on
    tx.putSource(plan.id, { ...s, busyUntil: t + REQUEST_TIMEOUT_MS + plan.spacingMs + CLOCK_SLACK_MS, claim: id });
    return { plan, job, id };
  }

  /** Writes what came of a request; returns the end of the hold when the source is to be left alone. */
  function settle(tx: LedgerTx, { plan, job, id }: Claim, o: Outcome, t: number): number | undefined {
    const s = tx.source(plan.id) ?? FRESH_SOURCE;
    const row = tx.jobs(plan.id).get(job.key);
    const refusals = o.verdict === 'refused' ? s.refusals + 1 : 0;
    const failed = o.verdict === 'failed' || refusals >= REFUSALS_ARE_A_FAILURE;
    const spaced = t + jittered(plan.spacingMs + CLOCK_SLACK_MS, 0.2, 5000);
    const next: SourceRow = { ...s, busyUntil: s.claim === id ? spaced : Math.max(s.busyUntil, spaced), refusals: failed ? 0 : refusals };
    let nextAt = jittered(job.nextAt(t) - t, 0.02, 600_000) + t;
    let heldUntil: number | undefined;
    if (failed) {
      next.failures = s.failures + 1;
      next.error = o.what;
      const hold = plan.holdsMs[Math.min(next.failures, plan.holdsMs.length) - 1];
      heldUntil = t + jittered(Math.max(hold, o.retryAfterMs ?? 0), 0.02, 600_000);
      next.heldUntil = Math.max(s.heldUntil, heldUntil);
      if (o.verdict === 'failed') nextAt = next.heldUntil;
    } else if (o.verdict === 'ok') {
      next.failures = 0;
      next.error = null;
      tx.putAnswer(job.key, { ...o.answer!, storedAt: t });
    }
    const ok = o.verdict === 'ok';
    tx.putJob(plan.id, job.key, { attemptAt: row?.attemptAt ?? t, successAt: ok ? t : (row?.successAt ?? 0), nextAt, failures: ok ? 0 : (row?.failures ?? 0) + 1, error: ok ? null : o.what });
    tx.putSource(plan.id, next);
    return heldUntil;
  }

  async function ask({ plan, job }: Claim, ctl: AbortController): Promise<Outcome> {
    let timedOut = false;
    let cancel = (): void => {};
    const late = new Promise<never>((_, reject) => {
      cancel = timer(() => {
        timedOut = true;
        ctl.abort();
        reject(new Error('timeout'));
      }, REQUEST_TIMEOUT_MS);
    });
    try {
      return await Promise.race([late, (async (): Promise<Outcome> => {
        const res = await opts.fetch(job.url(now()), { method: 'GET', headers: { 'user-agent': opts.userAgent, accept: ACCEPT }, redirect: 'manual', signal: ctl.signal });
        // a refusal's text is short; its size is no reason to lose the status
        const body = await readCapped(res, res.status === 200 ? plan.maxBytes : 256 * 1024).catch((e) => {
          if (res.status === 200) throw e;
          return new Uint8Array(0);
        });
        const verdict = plan.judge(res.status, body);
        const what = res.status !== 200 ? `answered ${res.status}` : verdict === 'unchanged' ? 'has nothing newer' : verdict === 'refused' ? 'has no answer for this target' : 'sent an unusable answer';
        return { verdict, what, retryAfterMs: retryAfterMs(res.headers.get('retry-after'), now(), MAX_RETRY_AFTER_MS), answer: { contentType: res.headers.get('content-type') ?? 'application/json', body } };
      })()]);
    } catch (e) {
      return { verdict: 'failed', what: timedOut ? 'did not answer in time' : e instanceof TooLarge ? 'sent an answer that is too large' : 'could not be reached' };
    } finally {
      cancel();
    }
  }

  async function run(c: Claim): Promise<void> {
    const ctl = new AbortController();
    flights.set(c.plan.id, ctl);
    const outcome = await ask(c, ctl);
    flights.delete(c.plan.id);
    if (!running) return; // stopped in the middle: the claim stands as it is
    unsettled.set(c.plan.id, { claim: c, outcome });
    pump();
  }

  /** Writes outcomes, then claims what is due, all in one transaction; sends the requests after it. */
  function pump(): void {
    if (!running) return;
    cancelTimer?.();
    const t = now();
    const m = mono();
    let wake = t + RENEW_MS;
    let claimed: Claim[] = [];
    try {
      const done = store.transact((tx) => {
        const holds: string[] = [];
        const mine = holdLease(tx, t);
        if (mine) followClock(tx, t, m);
        for (const { claim: c, outcome } of unsettled.values()) {
          const until = settle(tx, c, outcome, t);
          if (until !== undefined) holds.push(`${c.plan.label} ${outcome.what}; stopped until ${new Date(until).toISOString()}`);
        }
        const out: Claim[] = [];
        if (mine) {
          tx.setLease({ owner, expiresAt: t + LEASE_MS });
          tx.setSeenAt(t);
          for (const plan of plans) {
            if (flights.has(plan.id)) continue;
            const c = claim(tx, plan, t);
            if (typeof c === 'number') wake = Math.min(wake, c);
            else out.push(c);
          }
        }
        return { holds, out, mine };
      });
      unsettled.clear();
      claimed = done.out;
      // a process that waits for the lease keeps its idea of the time, in case the holder ended before it could move the ledger
      if (done.mine) base = { wall: t, mono: m };
      if (storeFails) log('the store works again');
      storeFails = false;
      done.holds.forEach(log);
    } catch (e) {
      // nothing was written, so nothing may be sent
      wake = t + RENEW_MS;
      if (!storeFails) log(`the store cannot be written, nothing is collected until it can: ${e instanceof Error ? e.message : String(e)}`);
      storeFails = true;
    }
    cancelTimer = timer(pump, Math.max(1, wake - t));
    for (const c of claimed) void run(c);
  }

  return {
    start() {
      if (running) return;
      running = true;
      base = { wall: now(), mono: mono() };
      pump();
    },
    stop() {
      if (!running) return;
      running = false;
      cancelTimer?.();
      for (const ctl of flights.values()) ctl.abort();
      try {
        store.transact((tx) => tx.dropLease(owner));
      } catch {
        /* it expires by itself */
      }
    },
  };
}

/** When each source is asked next, for the startup log: ms since the epoch, 0 = at once. */
export function nextRuns(store: RelayStore, plans: readonly SourcePlan[] = Object.values(PLANS)): { label: string; at: number }[] {
  return store.transact((tx) => plans.map((p) => {
    const rows = tx.jobs(p.id);
    const s = tx.source(p.id) ?? FRESH_SOURCE;
    return { label: p.label, at: Math.max(s.heldUntil, s.busyUntil, Math.min(...p.jobs.map((j) => rows.get(j.key)?.nextAt ?? 0))) };
  }));
}
