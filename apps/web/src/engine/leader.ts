import type { ConnectorHealth, DsnSnapshot, IssArrays, IssFix, TelemetryPoint } from '@eio/core';
import type { MinorPlanetStatus } from '../api/types';
import type { Clock } from './clock';

/**
 * Which tab polls. Every tab runs a data engine; one of them (the leader) talks to the network, the others (followers) show what
 * it fetched. Pure logic with the browser pieces injected (the lock manager, the channel, the clock), so tests run several tabs in
 * one process.
 *
 * Leadership is a Web Lock held for the engine's lifetime: `navigator.locks.request(LEADER_LOCK, ...)` with a promise that settles
 * only in `stop()`. The browser frees it when the tab or worker goes away, and the next waiting tab is granted it at once. The
 * first request uses `ifAvailable`, so a lone tab knows it leads right away. The protocol version is part of the lock and channel
 * names: a tab left open over a deploy that changes the protocol does not see the new tabs (and each side polls for itself).
 *
 * The channel carries: beats (every tab: role and its topics, so the leader knows who needs the `iss` feed and can drop a tab that
 * went silent without saying goodbye), `ran` (the leader finished a cached connector: followers re-read the cache), `event` (hub
 * events whose data is not in the cache), `health`, `snapshot` (the leader's answer to a new tab's `hello`) and `mp` (minor-planet
 * download state, sent by whichever tab downloads). Followers never rebroadcast what they receive.
 */
export const PROTOCOL = 1;
export const LEADER_LOCK = `eio:leader:v${PROTOCOL}`;
export const TABS_CHANNEL = `eio:tabs:v${PROTOCOL}`;
/** every tab sends a beat this often */
export const BEAT_MS = 5000;
/** the leader drops a tab it has not heard from for this long (three beats and a margin) */
export const PEER_TTL_MS = 16_000;
/** a follower shows the leader's data as stale after this long without any message from it */
export const LEADER_SILENT_MS = 16_000;
/** a follower whose page is visible takes the lock from a leader silent for this long (plus up to STEAL_JITTER_MS, per tab) */
export const STEAL_SILENT_MS = 20_000;
export const STEAL_JITTER_MS = 4000;
/** after a steal (either side) a tab does not steal again for this long */
export const STEAL_COOLDOWN_MS = 60_000;

export type Role = 'leader' | 'follower';

/** The part of `LockManager` used here. */
export interface LockManagerLike {
  request(name: string, options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal }, callback: (lock: unknown) => unknown): Promise<unknown>;
}

export interface TabChannel {
  postMessage(msg: unknown): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

/** Hub events whose data is only in memory: the leader sends them to the followers. */
export type RemoteEvent =
  | { type: 'dsn'; snapshot: DsnSnapshot }
  | { type: 'iss.fix'; fix: IssFix }
  | { type: 'iss.telemetry'; points: TelemetryPoint[] }
  | { type: 'iss.arrays'; arrays: IssArrays };

export type TabMessage =
  | { t: 'hello' }
  | { t: 'beat'; role: Role; topics: string[] }
  | { t: 'bye' }
  /** `ok: false`: the leader could not write the result to the store, so the followers read older data */
  | { t: 'ran'; ids: string[]; ok?: boolean }
  | { t: 'event'; ev: RemoteEvent }
  | { t: 'health'; health: ConnectorHealth[] }
  | { t: 'snapshot'; to: string; events: RemoteEvent[]; health: ConnectorHealth[] }
  | { t: 'mp'; status: MinorPlanetStatus };

type Wire = TabMessage & { v: number; from: string };

const TYPES = new Set(['hello', 'beat', 'bye', 'ran', 'event', 'health', 'snapshot', 'mp']);
const MAX_TOPICS = 16;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether a forwarded event has the shape the hub setters need. */
export function validEvent(ev: unknown): ev is RemoteEvent {
  if (!isObj(ev)) return false;
  switch (ev.type) {
    case 'dsn': return isObj(ev.snapshot) && Array.isArray(ev.snapshot.links) && ev.snapshot.links.every(isObj);
    case 'iss.fix': return isObj(ev.fix);
    case 'iss.telemetry': return Array.isArray(ev.points) && ev.points.every((p) => isObj(p) && typeof p.id === 'string');
    case 'iss.arrays': return isObj(ev.arrays);
    default: return false;
  }
}

const validHealth = (h: unknown): boolean => Array.isArray(h) && h.every((r) => isObj(r) && typeof r.id === 'string' && typeof r.status === 'string');

/** A message of this protocol from another tab with every part in the expected shape, or undefined (any other shape, another version, our own echo). */
export function parseWire(data: unknown, self: string): Wire | undefined {
  const m = data as Partial<Wire> | null;
  if (!isObj(m) || m.v !== PROTOCOL || typeof m.from !== 'string' || m.from === self || typeof m.t !== 'string' || !TYPES.has(m.t)) return undefined;
  const r = m as Record<string, unknown>;
  switch (m.t) {
    case 'beat':
      if ((r.role !== 'leader' && r.role !== 'follower') || !Array.isArray(r.topics)) return undefined;
      return { ...(m as Wire), topics: r.topics.filter((t): t is string => typeof t === 'string' && t.length <= 64).slice(0, MAX_TOPICS) } as Wire;
    case 'ran':
      if (!Array.isArray(r.ids) || !r.ids.every((i) => typeof i === 'string') || (r.ok !== undefined && typeof r.ok !== 'boolean')) return undefined;
      return m as Wire;
    case 'event': return validEvent(r.ev) ? m as Wire : undefined;
    case 'health': return validHealth(r.health) ? m as Wire : undefined;
    case 'snapshot': return typeof r.to === 'string' && Array.isArray(r.events) && r.events.every(validEvent) && validHealth(r.health) ? m as Wire : undefined;
    case 'mp': return isObj(r.status) && typeof r.status.state === 'string' ? m as Wire : undefined;
    default: return m as Wire;
  }
}

export interface LeaderHandlers {
  /** this tab was a follower and now holds the lock: start polling */
  onPromoted(): void;
  /** leader: the topics of the other tabs changed (a tab subscribed, unsubscribed, left or went silent) */
  onPeerTopics(added: string[], removed: string[]): void;
  /** follower: the leader finished these cached connectors */
  onRan(ids: string[], ok: boolean): void;
  /** follower: a hub event from the leader */
  onEvent(ev: RemoteEvent): void;
  /** follower: the leader's connector health */
  onHealth(health: ConnectorHealth[]): void;
  /** follower: the leader's answer to this tab's hello */
  onSnapshot(events: RemoteEvent[], health: ConnectorHealth[]): void;
  /** any tab: another tab's minor-planet download state */
  onMp(status: MinorPlanetStatus): void;
  /** follower: the leader has (not) been heard from lately */
  onLeaderSilent(silent: boolean): void;
  /** the lock was taken from this tab (it was silent too long): stop polling, this tab follows now */
  onDemoted(): void;
  /** leader: what a new tab needs at once */
  snapshot(): { events: RemoteEvent[]; health: ConnectorHealth[] } | Promise<{ events: RemoteEvent[]; health: ConnectorHealth[] }>;
}

export interface LeadershipOptions {
  tabId: string;
  locks: LockManagerLike;
  channel: (name: string) => TabChannel;
  clock: Clock;
  handlers: LeaderHandlers;
}

export class Leadership {
  role: Role = 'follower';
  /** the lock could not be requested at all: this tab polls for itself and sends nothing */
  solo = false;
  private channel?: TabChannel;
  private stopped = false;
  private release?: () => void;
  private abort = new AbortController();
  private beatTimer?: ReturnType<typeof setInterval>;
  private topics = new Set<string>();
  private peers = new Map<string, { at: number; topics: Set<string> }>();
  private lastLeaderSeen = 0;
  private lastTick = 0;
  private silent = false;
  private visible = false;
  private noStealUntil = 0;
  private stealTimer?: ReturnType<typeof setTimeout>;
  /** per tab, so two visible followers do not try at the same moment */
  private jitterMs: number;

  constructor(private o: LeadershipOptions) {
    let h = 0;
    for (const c of o.tabId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    this.jitterMs = 1 + (h % STEAL_JITTER_MS);
  }

  /** Joins the election; resolves with this tab's role as soon as the lock manager answers (immediately when the lock is free). */
  async start(): Promise<Role> {
    const { clock } = this.o;
    this.lastLeaderSeen = this.lastTick = clock.now();
    this.channel = this.o.channel(TABS_CHANNEL);
    this.channel.onmessage = (ev) => this.onMessage(ev.data);
    let decide!: (r: Role) => void;
    const decided = new Promise<Role>((res) => (decide = res));
    const fail = () => { this.solo = true; this.role = 'leader'; decide('leader'); };
    let held = false;
    try {
      void this.o.locks.request(LEADER_LOCK, { ifAvailable: true }, async (lock) => {
        if (lock && !this.stopped) {
          held = true;
          this.lead(false);
          decide('leader');
          await this.hold();
          return;
        }
        decide('follower');
        if (!this.stopped) this.queue({});
      }).then(() => this.lockEnded(held), (err) => (held ? this.lockEnded(held) : fail()));
    } catch {
      fail();
    }
    const role = await decided;
    if (this.solo) {
      this.close();
      return role;
    }
    this.beatTimer = clock.setInterval(() => this.tick(), BEAT_MS);
    this.send({ t: 'hello' });
    this.beat();
    return role;
  }

  private hold(): Promise<void> {
    return new Promise<void>((res) => (this.release = res));
  }

  /** Ask for the lock without `ifAvailable`: granted when the holder is gone (or, with `steal`, at once). */
  private queue(opts: { steal?: boolean }): void {
    if (this.stopped) return; // a steal that is granted cannot be taken back: never ask once stopped
    this.abort.abort();
    const ctl = (this.abort = new AbortController());
    const o = opts.steal ? { steal: true } : { signal: ctl.signal };
    // `held` belongs to this request: the abort of an older queued request must not be taken for a loss of the lock
    let held = false;
    void Promise.resolve(this.o.locks.request(LEADER_LOCK, o, async () => {
      if (this.stopped) return;
      held = true;
      this.lead(true);
      await this.hold();
    })).then(() => this.lockEnded(held), () => this.lockEnded(held));
  }

  /** A lock request of this tab ended: after it held the lock that is a loss (another tab stole it, or stop() released it). */
  private lockEnded(held: boolean): void {
    if (this.stopped || !held) return;
    this.demote();
  }

  private lead(promoted: boolean): void {
    this.role = 'leader';
    this.silent = false;
    this.peers.clear();
    if (!promoted) return;
    // a new leader learns the other tabs' topics from their answers to this hello
    this.send({ t: 'hello' });
    this.beat();
    this.o.handlers.onPromoted();
  }

  /** The lock is gone (taken by a tab that found this one silent): follow, drop the peers' topics, and wait in line again. */
  private demote(): void {
    this.role = 'follower';
    this.release?.();
    this.release = undefined;
    const now = this.o.clock.now();
    this.lastLeaderSeen = now;
    this.noStealUntil = now + STEAL_COOLDOWN_MS;
    for (const [id] of [...this.peers]) this.dropPeer(id);
    this.o.handlers.onDemoted();
    this.queue({});
    this.send({ t: 'hello' });
    this.beat();
  }

  /** The page tells its worker whether it is visible (only a visible tab takes the lead from a silent leader). */
  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  /** This tab's own topics, sent with every beat (at once when they change). */
  setTopics(topics: Iterable<string>): void {
    this.topics = new Set(topics);
    this.beat();
  }

  /** Stop: say goodbye and free the lock so the next tab leads. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.send({ t: 'bye' });
    this.o.clock.clearInterval(this.beatTimer);
    this.o.clock.clearTimeout(this.stealTimer);
    this.abort.abort();
    this.release?.();
    this.close();
  }

  private close(): void {
    try { this.channel?.close(); } catch { /* already closed */ }
    this.channel = undefined;
  }

  send(msg: TabMessage): void {
    if (!this.channel || this.stopped) return;
    try {
      this.channel.postMessage({ ...msg, v: PROTOCOL, from: this.o.tabId });
    } catch { /* a closed channel: the other tabs notice the missing beats */ }
  }

  /** ms since the leader was last heard from (followers) */
  get leaderAgeMs(): number {
    return this.o.clock.now() - this.lastLeaderSeen;
  }

  /** Whether another tab is listening (the leader skips big sends when it is alone). */
  get hasPeers(): boolean {
    return this.peers.size > 0;
  }

  private beat(): void {
    this.send({ t: 'beat', role: this.role, topics: [...this.topics] });
  }

  private tick(): void {
    const now = this.o.clock.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    this.beat();
    if (this.role === 'leader') {
      for (const [id, p] of this.peers) if (now - p.at > PEER_TTL_MS) this.dropPeer(id);
      return;
    }
    if (gap > BEAT_MS * 2.5) {
      // this worker itself was not running (a suspended tab just woke up): silence measured across that gap says nothing about the
      // leader. Ask it, and give it time to answer before judging.
      this.lastLeaderSeen = now;
      this.send({ t: 'hello' });
      return;
    }
    const age = now - this.lastLeaderSeen;
    if (!this.silent && age > LEADER_SILENT_MS) {
      this.silent = true;
      this.o.handlers.onLeaderSilent(true);
    }
    if (this.visible && age > STEAL_SILENT_MS && now >= this.noStealUntil && !this.stealTimer) {
      // each tab waits its own offset (finer than a tick) and looks again: a beat from the tab that stole first ends the others' wish
      this.stealTimer = this.o.clock.setTimeout(() => { this.stealTimer = undefined; this.trySteal(); }, this.jitterMs);
    }
  }

  private trySteal(): void {
    const now = this.o.clock.now();
    if (this.stopped || this.role !== 'follower' || !this.visible || now < this.noStealUntil) return;
    if (now - this.lastLeaderSeen <= STEAL_SILENT_MS) return;
    this.noStealUntil = now + STEAL_COOLDOWN_MS;
    this.queue({ steal: true });
  }

  private dropPeer(id: string): void {
    const p = this.peers.get(id);
    this.peers.delete(id);
    if (p?.topics.size) this.o.handlers.onPeerTopics([], [...p.topics]);
  }

  private fromLeader(): void {
    this.lastLeaderSeen = this.o.clock.now();
    if (this.silent) {
      this.silent = false;
      this.o.handlers.onLeaderSilent(false);
    }
  }

  private onMessage(data: unknown): void {
    const m = parseWire(data, this.o.tabId);
    if (!m || this.stopped) return;
    try {
      this.handle(m);
    } catch (err) {
      console.warn(`[tabs] dropped a ${m.t} message: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handle(m: Wire): void {
    const h = this.o.handlers;
    switch (m.t) {
      case 'hello':
        // everyone answers with a beat (a new leader learns the topics); the leader also hands over what it knows
        this.beat();
        if (this.role === 'leader') void Promise.resolve(h.snapshot()).then((s) => this.send({ t: 'snapshot', to: m.from, ...s }), () => undefined);
        return;
      case 'beat':
        if (m.role === 'leader') {
          if (this.role === 'follower') this.fromLeader();
          return;
        }
        if (this.role === 'leader') {
          const prev = this.peers.get(m.from)?.topics ?? new Set<string>();
          const next = new Set(m.topics);
          this.peers.set(m.from, { at: this.o.clock.now(), topics: next });
          const added = [...next].filter((t) => !prev.has(t)), removed = [...prev].filter((t) => !next.has(t));
          if (added.length || removed.length) h.onPeerTopics(added, removed);
        }
        return;
      case 'bye':
        if (this.role === 'leader') this.dropPeer(m.from);
        return;
      case 'ran':
        if (this.role === 'follower') { this.fromLeader(); h.onRan(m.ids, m.ok !== false); }
        return;
      case 'event':
        if (this.role === 'follower') { this.fromLeader(); h.onEvent(m.ev); }
        return;
      case 'health':
        if (this.role === 'follower') { this.fromLeader(); h.onHealth(m.health); }
        return;
      case 'snapshot':
        if (this.role === 'follower' && m.to === this.o.tabId) { this.fromLeader(); h.onSnapshot(m.events, m.health); }
        return;
      case 'mp':
        h.onMp(m.status);
    }
  }
}
