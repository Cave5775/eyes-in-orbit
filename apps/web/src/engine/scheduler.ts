import type { ConnectorHealth } from '@eio/core';
import { systemClock, type Clock, type TimerHandle } from './clock';
import type { EngineConfig as Config } from './config';
import type { Cached, Http, RequestOptions } from './http';
import { LimitedError } from './net/limiter';
import { FEED_SOURCE } from './net/limits';
import type { Hub } from './hub';
import type { KvStore } from './store';

/**
 * Thrown by `run` when the connector needs credentials that are not set. The feed then reads as a stub (grey, "needs credentials"),
 * not as a failing one: nothing is wrong with an optional feed the user has no account for. The message should start with "Needs".
 */
export class NeedsCredentialsError extends Error {
  override name = 'NeedsCredentialsError';
}

export interface ConnectorContext {
  hub: Hub;
  config: Config;
  store: KvStore;
  http: Http;
  clock: Clock;
  /** this connector's mutable health record */
  health: ConnectorHealth;
  /** aborted when this tab stops polling (it lost the lead, or the engine stops) while the run is going: stop at the next request, close what is open */
  signal?: AbortSignal;
  log(msg: string): void;
  /** a run that stays open (a socket) calls this when data arrives: the feed reads ok now, not only when the run ends */
  delivering?(): void;
  /** report a partial failure: the run still counts as ok but is retried sooner than the normal interval */
  softFail(msg: string, retryInMs?: number): void;
  /** `http.cachedFetch` that also records cache usage in the health record */
  cachedFetch<T>(key: string, url: string, ttlMs: number, parse: (text: string) => T, headers?: Record<string, string>, ro?: CachedFetchOptions): Promise<Cached<T>>;
}

/** Request options plus `staleRetryMs`: how soon a run that fell back to a stale copy is retried (default 5 min; at least the limiter's retry time when a limit applies). */
export interface CachedFetchOptions extends RequestOptions {
  staleRetryMs?: number;
}

/**
 * What the first pass at startup reads: the cache, never the network. `http` must be cache-only (`cacheOnly: true`) and `store` a
 * read-only view of the kv store (`readOnlyKv`), so a connector that notices a stale or missing row cannot record a failure, a
 * backoff gate or a limiter block over it.
 */
export interface Hydration {
  http: Http;
  store: KvStore;
}

export interface Connector {
  readonly id: string;
  /** ms between runs (measured from the end of the previous run); omit to run once */
  readonly intervalMs?: number;
  /** ms before the first run (a random 0-1 s is added) */
  readonly startDelayMs?: number;
  /** only run while this WS topic has subscribers */
  readonly topic?: string;
  /** false for connectors that never use the network (they still run when offline) */
  readonly network?: boolean;
  /** report a fixed `stub` status (with the returned note) and never run; return undefined when the connector can run */
  stub?(config: Config): string | undefined;
  /** called once at startup (register static entities, timers) */
  start?(ctx: ConnectorContext): void | Promise<void>;
  /** one poll; throw to report an error and back off */
  run?(ctx: ConnectorContext): Promise<void>;
  stop?(): void;
}

const MAX_BACKOFF_MS = 15 * 60_000;
const STALE_RETRY_MS = 5 * 60_000;
const HYDRATE_TIMEOUT_MS = 10_000;

interface Slot {
  connector: Connector;
  ctx: ConnectorContext;
  timer?: TimerHandle;
  failures: number;
  running: boolean;
  stopped: boolean;
  /** waiting for topic subscribers */
  gated: boolean;
  /** last run fell back to a stale cache entry */
  stale: boolean;
  /** retry delay requested by `softFail` or a stale-cache fallback */
  retryInMs?: number;
  /** cachedFetch calls so far in the current run */
  fetches: number;
  /** a write of this connector's own to the store failed during the run */
  storageFailed: boolean;
  /** the run was refused by the request limiter: do not run again before this time */
  limitedUntil?: number;
}

/** Runs connectors on their own timers with jittered starts, exponential backoff and health records. */
export class Scheduler {
  private slots = new Map<string, Slot>();
  private healthTimer?: TimerHandle;
  private clock: Clock;
  /** false in a follower tab: connectors that read the network do not run, they are re-read from the cache (`rehydrate`) */
  private leading: boolean;
  /** the startup pass (connector starts and the cache pass) is over and the timers were armed */
  private began = false;
  /** counts demotions: a run that began before one must not schedule or announce afterwards */
  private epoch = 0;
  /** aborted by demote() and stop(); each run takes the one that is current when it starts */
  private ctl = new AbortController();
  private rehydrating = new Map<string, { again: boolean }>();

  constructor(
    private deps: {
      hub: Hub; config: Config; store: KvStore; http: Http; clock?: Clock; hydrate?: Hydration;
      /** start as a follower (default: a leader that polls) */
      follower?: boolean;
      /** a connector's run finished without error (the leader tells the follower tabs); `shared`: none of its own writes to the store failed */
      onRan?: (id: string, shared: boolean) => void;
    },
    connectors: Connector[],
    private jitterMs = 1000,
    private hydrateTimeoutMs = HYDRATE_TIMEOUT_MS,
  ) {
    this.clock = deps.clock ?? systemClock;
    this.leading = !deps.follower;
    for (const connector of connectors) {
      const health = deps.hub.healthOf(connector.id);
      if (deps.config.offline && connector.network !== false) health.offline = true;
      const slot: Slot = {
        connector, failures: 0, running: false, stopped: false, gated: false, stale: false, fetches: 0, storageFailed: false,
        ctx: {
          hub: deps.hub, config: deps.config, store: failureWatch(deps.store, () => { slot.storageFailed = true; }), http: deps.http, clock: this.clock, health,
          log: (msg) => console.log(`[${connector.id}] ${msg}`),
          delivering: () => {
            const changed = health.status !== 'ok' || health.lastError !== undefined;
            slot.failures = 0;
            Object.assign(health, { status: 'ok', lastOkAt: this.clock.now(), lastError: undefined, failures: 0 });
            if (changed) void this.emitHealth();
          },
          softFail: (msg, retryInMs) => {
            slot.stale = true;
            slot.retryInMs = Math.min(slot.retryInMs ?? Infinity, retryInMs ?? STALE_RETRY_MS);
            health.lastError = msg;
            health.lastErrorAt = this.clock.now();
          },
          cachedFetch: async (key, url, ttl, parse, headers, ro) => {
            // a run of a tab that stopped polling sends nothing more
            if (slot.ctx.signal?.aborted) throw new Error('this tab no longer polls');
            const res = await deps.http.cachedFetch(key, url, ttl, parse, headers, ro);
            if (res.storageError) slot.storageFailed = true;
            // true only when every response of this run came from the cache
            health.fromCache = slot.fetches++ === 0 ? res.fromCache : !!health.fromCache && res.fromCache;
            // a stale copy is served; a limited request is retried when the limiter allows it, a failed one after `staleRetryMs`
            if (res.stale) slot.ctx.softFail(res.error ?? 'serving stale cache', res.limitedUntil !== undefined ? Math.max(res.limitedUntil - this.clock.now(), 1000) : ro?.staleRetryMs);
            return res;
          },
        },
      };
      this.slots.set(connector.id, slot);
    }
    // the health records show each feed's request budget and block time from the limiter
    deps.hub.limitOf = (id) => (FEED_SOURCE[id] ? deps.http.limiter.status(FEED_SOURCE[id]) : undefined);
    deps.hub.on('topic', ({ topic, count }: { topic: string; count: number }) => {
      if (count !== 1) return;
      for (const s of this.slots.values()) if (s.gated && s.connector.topic === topic) this.kick(s.connector.id);
    });
  }

  async start(): Promise<void> {
    const runnable: Slot[] = [];
    for (const slot of this.slots.values()) {
      const { connector, ctx } = slot;
      const stubNote = connector.stub?.(this.deps.config);
      if (stubNote) {
        Object.assign(ctx.health, { status: 'stub', note: stubNote });
        continue;
      }
      try {
        await connector.start?.(ctx);
      } catch (err) {
        this.fail(slot, err);
      }
      if (connector.run) runnable.push(slot);
    }
    // everything the cache holds is in the hub before the first request goes out (and before any run could replace it with newer data)
    if (this.deps.hydrate) await this.hydrate(runnable);
    // a promotion that came during this pass only set the flag: the timers are armed now, never before the pass ended
    this.began = true;
    for (const slot of runnable) this.schedule(slot, (slot.connector.startDelayMs ?? 0) + this.clock.random() * this.jitterMs);
    this.healthTimer = this.clock.setInterval(() => void this.emitHealth(), 30_000);
  }

  /**
   * One cache-only run of every connector that reads the network: the same `run` the timer will call, with a context whose http
   * never sends and whose store cannot be written, and a throwaway health record. A connector with no cached data fails here quietly.
   * Live feeds (a `topic`) and offline ones (`network: false`, which run normally anyway) are skipped.
   */
  private async hydrate(slots: Slot[]): Promise<void> {
    const { hub, config } = this.deps;
    const { http, store } = this.deps.hydrate!;
    // a run that is still going when the pass ends (it timed out) must not write to the hub later, over newer data
    const gate = { open: true };
    const WRITERS = new Set<PropertyKey>(['upsert', 'setLaunches', 'setArticles', 'setDsn', 'setIssFix', 'setArrays', 'setTelemetry']);
    const guarded = new Proxy(hub, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        return WRITERS.has(prop) ? (...args: unknown[]) => (gate.open ? v.apply(target, args) : 0) : v.bind(target);
      },
    });
    await Promise.all(slots.filter((s) => s.connector.network !== false && !s.connector.topic).map(async (slot) => {
      const ctx: ConnectorContext = {
        hub: guarded, config, store, http, clock: this.clock, health: { id: slot.connector.id, status: 'idle', runs: 0 },
        log: () => undefined, softFail: () => undefined,
        cachedFetch: (key, url, ttl, parse, headers, ro) => http.cachedFetch(key, url, ttl, parse, headers, { ...ro, cacheOnly: true }),
      };
      let timer: TimerHandle | undefined;
      try {
        await Promise.race([
          slot.connector.run!(ctx),
          new Promise<never>((_, reject) => { timer = this.clock.setTimeout(() => reject(new Error('hydration timed out')), this.hydrateTimeoutMs); }),
        ]);
        // what the page shows now is the last cached copy, not a fresh answer: the first real run replaces this
        Object.assign(slot.ctx.health, { fromCache: true, note: slot.ctx.health.note ?? 'showing the last cached data' });
      } catch {
        /* nothing cached for this connector, or it needs the network: the first real run decides */
      } finally {
        this.clock.clearTimeout(timer);
      }
    }));
    gate.open = false;
  }

  /**
   * This tab became the leader (the previous one went away): the network connectors start their timers, each after its own start
   * delay and a jitter. A connector whose cached row is still fresh sends nothing; the limiter's persisted spacing and caps hold for the rest.
   */
  promote(): void {
    if (this.leading) return;
    this.leading = true;
    if (!this.began) return; // `start()` arms the timers when its pass ends
    for (const slot of this.slots.values()) {
      const { connector, ctx } = slot;
      if (slot.stopped || !connector.run || connector.network === false || connector.stub?.(this.deps.config)) continue;
      this.schedule(slot, (connector.startDelayMs ?? 0) + this.clock.random() * 1000);
    }
  }

  /**
   * This tab lost the lead (another tab took it): the network connectors stop. Timers are cleared, a run in flight finishes without
   * scheduling or announcing, and a topic-gated connector (the ISS socket) is told its topic has no subscribers.
   */
  demote(): void {
    if (!this.leading) return;
    this.leading = false;
    this.epoch++;
    this.ctl.abort();
    this.ctl = new AbortController();
    for (const slot of this.slots.values()) {
      const { connector, ctx } = slot;
      if (connector.network === false) continue;
      this.clock.clearTimeout(slot.timer);
      slot.timer = undefined;
      ctx.health.nextRunAt = undefined;
    }
  }

  /** Follower: the leader ran these connectors; read what they left in the cache (no request, no store write). One pass per connector at a time; a run announced meanwhile means one more pass. */
  async rehydrate(ids: string[]): Promise<void> {
    await Promise.all(ids.map((id) => this.rehydrateOne(id)));
  }

  private async rehydrateOne(id: string): Promise<void> {
    const busy = this.rehydrating.get(id);
    if (busy) {
      busy.again = true;
      return;
    }
    const state = { again: false };
    this.rehydrating.set(id, state);
    try {
      do {
        state.again = false;
        const slot = this.slots.get(id);
        if (this.leading || !this.deps.hydrate || !slot || slot.stopped || !slot.connector.run) return;
        // credentials were set since this tab started: the connector is no longer a stub
        if (slot.ctx.health.status === 'stub' && !slot.connector.stub?.(this.deps.config)) await this.refresh(id);
        if (slot.ctx.health.status !== 'stub') await this.hydrate([slot]);
      } while (state.again);
    } finally {
      this.rehydrating.delete(id);
    }
  }

  stop(): void {
    this.ctl.abort();
    this.clock.clearInterval(this.healthTimer);
    for (const s of this.slots.values()) {
      s.stopped = true;
      this.clock.clearTimeout(s.timer);
      s.connector.stop?.();
    }
  }

  /**
   * Re-evaluate a connector after its configuration (credentials) changed: a stub becomes runnable, or the other way
   * round; one that was stubbed or failing runs right away so the new values are tried at once.
   */
  async refresh(id: string): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot || slot.stopped) return;
    const { connector, ctx } = slot;
    const wasStub = ctx.health.status === 'stub';
    const stubNote = connector.stub?.(this.deps.config);
    if (stubNote) {
      this.clock.clearTimeout(slot.timer);
      Object.assign(ctx.health, { status: 'stub', note: stubNote, nextRunAt: undefined });
    } else if (wasStub || ctx.health.status === 'error') {
      if (wasStub) {
        Object.assign(ctx.health, { status: 'idle', note: undefined });
        try {
          await connector.start?.(ctx);
        } catch (err) {
          this.fail(slot, err);
        }
      }
      if (connector.run) this.schedule(slot, 0);
    }
    await this.emitHealth();
  }

  /** Announce the health records (with each feed's current request budget) to the hub's listeners. */
  private async emitHealth(): Promise<void> {
    const { hub } = this.deps;
    try {
      hub.emit('health', await hub.healthList());
    } catch (err) {
      // e.g. the store rejecting a limit read: the announcement is lost, the connectors keep running
      console.warn(`[scheduler] health announcement failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Run a connector as soon as possible (used when its topic gains a subscriber). */
  kick(id: string): void {
    const slot = this.slots.get(id);
    if (slot && !slot.running && !slot.stopped && slot.connector.run) this.schedule(slot, 0);
  }

  private schedule(slot: Slot, delayMs: number): void {
    if (!this.leading && slot.connector.network !== false) return; // a follower does not poll
    this.clock.clearTimeout(slot.timer);
    slot.ctx.health.nextRunAt = this.clock.now() + delayMs;
    slot.timer = this.clock.setTimeout(() => void this.runOnce(slot), delayMs);
  }

  private async runOnce(slot: Slot): Promise<void> {
    const { connector, ctx } = slot;
    const { hub, config } = this.deps;
    if (slot.stopped || slot.running) return;
    slot.gated = !!connector.topic && hub.subscribers(connector.topic) === 0;
    if (slot.gated) {
      Object.assign(ctx.health, { status: 'idle', note: `waiting for subscribers to "${connector.topic}"`, nextRunAt: undefined });
      return;
    }
    slot.running = true;
    Object.assign(ctx.health, { running: true, nextRunAt: undefined });
    const before = `${ctx.health.status}|${ctx.health.lastError}`;
    const epoch = this.epoch;
    slot.stale = false;
    slot.retryInMs = undefined;
    slot.fetches = 0;
    slot.storageFailed = false;
    ctx.signal = this.ctl.signal;
    slot.limitedUntil = undefined;
    ctx.health.fromCache = false;
    ctx.health.note = undefined;
    ctx.health.runs++;
    try {
      await connector.run!(ctx);
      slot.failures = 0;
      Object.assign(ctx.health, { status: 'ok', lastOkAt: this.clock.now(), failures: 0 });
      if (!slot.stale) ctx.health.lastError = undefined;
      if (/^waiting for the request spacing/.test(ctx.health.note ?? '')) ctx.health.note = undefined;
      if (epoch === this.epoch) this.deps.onRan?.(connector.id, !slot.storageFailed);
    } catch (err) {
      // the tab stopped polling during the run: whatever stopped it is not the connector's failure
      if (ctx.signal?.aborted) { /* nothing to record */ }
      else if (err instanceof LimitedError) this.limited(slot, err);
      else if (err instanceof NeedsCredentialsError) {
        slot.failures = 0;
        Object.assign(ctx.health, { status: 'stub', note: err.message, lastError: undefined, failures: 0 });
      }
      else this.fail(slot, err);
    }
    slot.running = false;
    ctx.health.running = undefined;
    // demoted while the run was in flight: no next timer, nothing announced (unless this tab has been promoted again since)
    if (epoch !== this.epoch && !this.leading) return;
    const offlineDone = config.offline && connector.network !== false;
    if (offlineDone) {
      if (ctx.health.status === 'error') Object.assign(ctx.health, { status: 'disabled', note: 'OFFLINE=1 and nothing cached' });
      ctx.health.nextRunAt = undefined;
    } else if (!slot.stopped && connector.intervalMs !== undefined) {
      this.schedule(slot, this.nextDelay(slot));
      if (ctx.health.status === 'stub') ctx.health.nextRunAt = undefined; // it only looks for credentials again; saving them runs it at once
    } else ctx.health.nextRunAt = undefined;
    // The next run is scheduled before health goes out: a storage failure while reading the limits must not stop this connector,
    // and a kick() or refresh() during the announcement must not be pushed back to the normal delay.
    // Fast pollers (iss-rest every 2 s) only announce health when it changes.
    if ((connector.intervalMs ?? Infinity) >= 30_000 || before !== `${ctx.health.status}|${ctx.health.lastError}`) {
      await this.emitHealth();
    }
  }

  private fail(slot: Slot, err: unknown): void {
    slot.failures++;
    const msg = err instanceof Error ? err.message : String(err);
    Object.assign(slot.ctx.health, { status: 'error', lastError: msg, lastErrorAt: this.clock.now(), failures: slot.failures });
    slot.ctx.log(`error: ${msg}`);
  }

  /**
   * The request limiter refused this run: nothing was sent. A spacing gap only waits (no error); a cap or block shows as an
   * orange "rate limited until" (the feed keeps `ok` when it has delivered data before). Not a failure for the backoff.
   */
  private limited(slot: Slot, err: LimitedError): void {
    const { health } = slot.ctx;
    slot.limitedUntil = err.retryAt;
    if (err.blockKind === 'failure') {
      // our own backoff after real failures: the feed is still failing, so it counts like a failed run (it can go red "repeated")
      this.fail(slot, err);
      return;
    }
    if (err.kind === 'spacing') {
      health.note = `waiting for the request spacing (${err.reason})`;
      return;
    }
    Object.assign(health, {
      status: health.lastOkAt !== undefined ? 'ok' : 'error', lastError: err.message, lastErrorAt: this.clock.now(), failures: health.failures ?? 0,
    });
    slot.ctx.log(err.message);
  }

  private nextDelay(slot: Slot): number {
    if (slot.limitedUntil !== undefined) return Math.max(slot.limitedUntil - this.clock.now(), 1000);
    const interval = slot.connector.intervalMs!;
    if (!slot.failures) return slot.stale ? Math.min(interval, slot.retryInMs ?? STALE_RETRY_MS) : interval;
    const base = Math.min(Math.max(interval, 1000), 30_000);
    const cap = interval < 60_000 ? 60_000 : Math.min(interval, MAX_BACKOFF_MS);
    return Math.min(base * 2 ** (slot.failures - 1), cap) * (0.9 + this.clock.random() * 0.2);
  }
}

/** A view of the store that tells `onFail` when a write through it is refused (quota, closed database); the error still reaches the caller. */
function failureWatch(store: KvStore, onFail: () => void): KvStore {
  const WRITES = new Set<PropertyKey>(['put', 'putBlob', 'delete']);
  return new Proxy(store, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (!WRITES.has(prop)) return v.bind(target);
      return async (...args: unknown[]) => {
        try {
          return await v.apply(target, args);
        } catch (err) {
          onFail();
          throw err;
        }
      };
    },
  });
}
