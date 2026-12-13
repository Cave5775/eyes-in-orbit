import type { ConnectorHealth } from '@eio/core';
import type { MinorPlanetStatus } from '../api/types';
import { systemClock, type Clock } from './clock';
import { CONNECTOR_SYNC, FORWARDED_EVENTS, applyRemoteEvent, eventsOf, mergeHealth } from './follow';
import type { Hub } from './hub';
import { Leadership, type LockManagerLike, type RemoteEvent, type Role, type TabChannel } from './leader';
import type { Scheduler } from './scheduler';

/** The browser pieces the tabs coordinate through. `null` for either one means this tab polls for itself. */
export interface TabsOptions {
  locks: LockManagerLike | null;
  channel: ((name: string) => TabChannel) | null;
  tabId?: string;
  clock?: Clock;
  /** coordinate only when the store is shared between tabs (IndexedDB); a memory store is private to the tab (default true) */
  requirePersistent?: boolean;
}

export function browserTabs(): TabsOptions {
  return {
    locks: typeof navigator !== 'undefined' && navigator.locks ? (navigator.locks as unknown as LockManagerLike) : null,
    channel: typeof BroadcastChannel === 'undefined' ? null : (n) => new BroadcastChannel(n) as unknown as TabChannel,
  };
}

const newTabId = (): string => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export interface TabSyncDeps {
  hub: Hub;
  /** the store is IndexedDB (shared with the other tabs) */
  persistent: boolean;
  /** the connectors that poll changed hands or the leader's health changed: push health to the page */
  onHealth(): void;
  /** another tab's minor-planet download state */
  onRemoteMp(status: MinorPlanetStatus): void;
  /** the leader finished a store-backed connector (minor planets): read the stored state again */
  onStoreChanged(): void;
}

/**
 * Wires one tab's engine to the others: who leads (`Leadership`), the topics of the other tabs as subscribers of this hub, the
 * hub events the leader forwards, the announcements that make a follower re-read the cache, and the health a follower shows. With no
 * locks or channel, or a memory-only store, it does nothing and the tab polls for itself (`active` is false, the role is `leader`).
 */
export class TabSync {
  role: Role = 'leader';
  readonly active: boolean;
  private lead?: Leadership;
  private scheduler?: Scheduler;
  private pendingRan = new Set<string>();
  private leaderHealth?: ConnectorHealth[];
  private lastHealth: ConnectorHealth[] = [];
  private silent = false;
  /** a remote event is being applied: the hub listeners below must not send it on */
  private applying = false;
  private offHub: (() => void)[] = [];

  constructor(private deps: TabSyncDeps, private opts: TabsOptions | null) {
    this.active = !!opts && !!opts.locks && !!opts.channel && (deps.persistent || opts.requirePersistent === false);
  }

  /** Join the election. Resolves with this tab's role at once when the lock is free (a lone tab) or taken. */
  async start(): Promise<Role> {
    if (!this.active) return this.role;
    const o = this.opts!;
    const { hub } = this.deps;
    const lead = (this.lead = new Leadership({
      tabId: o.tabId ?? newTabId(), locks: o.locks!, channel: o.channel!, clock: o.clock ?? systemClock,
      handlers: {
        onPromoted: () => {
          this.role = 'leader';
          this.leaderHealth = undefined;
          this.scheduler?.promote();
          this.deps.onHealth();
        },
        onPeerTopics: (added, removed) => {
          // a topic another tab needs counts as a subscriber here, so the connector gated on it runs for them too
          for (const t of added) hub.subscribe(t);
          for (const t of removed) hub.unsubscribe(t);
        },
        onRan: (ids) => {
          if (!this.scheduler) ids.forEach((i) => this.pendingRan.add(i));
          else this.reread(ids);
        },
        onEvent: (ev) => this.apply([ev]),
        onHealth: (health) => {
          this.leaderHealth = health;
          this.deps.onHealth();
        },
        onSnapshot: (events, health) => {
          this.apply(events);
          this.leaderHealth = health;
          this.deps.onHealth();
        },
        onMp: (status) => this.deps.onRemoteMp(status),
        onLeaderSilent: (silent) => {
          this.silent = silent;
          this.deps.onHealth();
        },
        snapshot: () => ({ events: eventsOf(hub), health: this.lastHealth }),
      },
    }));
    for (const type of FORWARDED_EVENTS) {
      const [event, pick] = FORWARD[type];
      const fn = (payload: unknown) => this.forward(pick(payload));
      hub.on(event as 'dsn', fn as never);
      this.offHub.push(() => hub.off(event as 'dsn', fn as never));
    }
    const onHealth = (list: ConnectorHealth[]) => {
      this.lastHealth = list;
      if (this.lead && this.role === 'leader' && this.lead.hasPeers) this.lead.send({ t: 'health', health: list });
    };
    hub.on('health', onHealth);
    this.offHub.push(() => hub.off('health', onHealth));
    this.role = await lead.start();
    if (lead.solo) this.disable();
    return this.role;
  }

  /** The scheduler exists now: announcements that arrived while the engine was starting are read. */
  attach(scheduler: Scheduler): void {
    this.scheduler = scheduler;
    if (this.pendingRan.size) {
      const ids = [...this.pendingRan];
      this.pendingRan.clear();
      this.reread(ids);
    }
  }

  private disable(): void {
    this.offHub.forEach((f) => f());
    this.offHub = [];
    this.lead = undefined;
    this.role = 'leader';
  }

  private reread(ids: string[]): void {
    const cached = ids.filter((id) => CONNECTOR_SYNC[id]?.kind === 'cache');
    if (cached.length) void this.scheduler?.rehydrate(cached).catch(() => undefined);
    if (ids.some((id) => CONNECTOR_SYNC[id]?.kind === 'store')) this.deps.onStoreChanged();
  }

  private apply(events: RemoteEvent[]): void {
    this.applying = true;
    try {
      for (const ev of events) applyRemoteEvent(this.deps.hub, ev);
    } finally {
      this.applying = false;
    }
  }

  private forward(ev: RemoteEvent | undefined): void {
    if (!ev || this.applying || !this.lead || this.role !== 'leader' || !this.lead.hasPeers) return;
    this.lead.send({ t: 'event', ev });
  }

  /** the scheduler's `onRan`: the leader tells the followers which cached connector has new data in the store */
  announceRan = (id: string): void => {
    const kind = CONNECTOR_SYNC[id]?.kind;
    if (this.role === 'leader' && this.lead?.hasPeers && (kind === 'cache' || kind === 'store')) this.lead.send({ t: 'ran', ids: [id] });
  };

  /** this tab's page subscribed to or left these topics */
  setTopics(topics: Iterable<string>): void {
    this.lead?.setTopics(topics);
  }

  /** this tab's minor-planet download state, for the other tabs (any tab may download) */
  publishMp(status: MinorPlanetStatus): void {
    this.lead?.send({ t: 'mp', status });
  }

  /** the records a follower shows: the leader's for the connectors that poll */
  health(own: ConnectorHealth[]): ConnectorHealth[] {
    if (!this.active || this.role === 'leader') return own;
    return mergeHealth(own, this.leaderHealth, this.silent ? this.lead?.leaderAgeMs : undefined);
  }

  stop(): void {
    this.offHub.forEach((f) => f());
    this.offHub = [];
    this.lead?.stop();
  }
}

/** hub event name and how its payload becomes a forwarded event, for each forwarded type */
const FORWARD: Record<RemoteEvent['type'], [string, (p: unknown) => RemoteEvent]> = {
  dsn: ['dsn', (snapshot) => ({ type: 'dsn', snapshot } as RemoteEvent)],
  'iss.fix': ['iss.fix', (fix) => ({ type: 'iss.fix', fix } as RemoteEvent)],
  'iss.telemetry': ['iss.telemetry', (points) => ({ type: 'iss.telemetry', points } as RemoteEvent)],
  'iss.arrays': ['iss.arrays', (arrays) => ({ type: 'iss.arrays', arrays } as RemoteEvent)],
};
