import type { ConnectorHealth } from '@eio/core';
import { applyDsnLinks } from './connectors/dsn';
import type { Hub } from './hub';
import type { RemoteEvent } from './leader';

/**
 * How each connector's data reaches a follower tab (a tab that does not poll, see `leader.ts`). One table, one row per connector id
 * (a test checks that every connector of the engine has a row):
 *
 * - `local`   needs no network (`network: false`), so every tab runs it itself, as before.
 * - `cache`   the leader's run leaves the data in the shared store (an HTTP cache row or a kv row). The leader announces the run, and
 *             the follower runs the same connector again in the scheduler's cache-only hydrate mode: its hub fills from the store, with
 *             no request and no write. Nothing but the connector id travels between the tabs.
 * - `memory`  the data exists only in the leader's hub (the request is not cached). The leader sends the named hub events and the
 *             follower feeds them into its own hub (`applyRemoteEvent`). `events` lists what is sent; they are small (a DSN snapshot
 *             of some dozen links, an ISS fix, a handful of telemetry points).
 * - `store`   the result is a large blob in the store (minor planets, 64k-orbit chunks): nothing is replayed; a tab reads the stored
 *             state when told, and the page streams the chunks from its own worker.
 * - `stub`    reports a fixed `stub` status and never runs.
 */
export type SyncKind = 'local' | 'cache' | 'memory' | 'store' | 'stub';

export const CONNECTOR_SYNC: Record<string, { kind: SyncKind; events?: RemoteEvent['type'][]; why: string }> = {
  bodies: { kind: 'local', why: 'static body table' },
  observatories: { kind: 'local', why: 'static observatory table' },
  flightclub: { kind: 'local', why: 'trajectory files bundled with the app' },
  celestrak: { kind: 'cache', why: 'http cache rows celestrak:<group>' },
  launchlibrary: { kind: 'cache', why: 'http cache rows ll2:upcoming and ll2:previous' },
  snapi: { kind: 'cache', why: 'http cache row snapi:global' },
  'surface-sites': { kind: 'cache', why: 'http cache rows of the MMGIS traverses' },
  horizons: { kind: 'cache', why: 'http cache rows of the Horizons vectors' },
  'horizons-bodies': { kind: 'cache', why: 'http cache rows of the body ephemerides' },
  spacetrack: { kind: 'cache', why: 'kv row of the Starlink element sets' },
  dsn: { kind: 'memory', events: ['dsn'], why: 'the poll is not cached: snapshot only in the hub (its probe attributes are derived from it)' },
  'iss-rest': { kind: 'memory', events: ['iss.fix'], why: 'the poll is not cached: fix only in the hub' },
  'iss-live': { kind: 'memory', events: ['iss.telemetry', 'iss.arrays'], why: 'a live socket: telemetry and arrays only in the hub' },
  'minor-planets': { kind: 'store', why: 'chunk rows in the store; the download state travels as `mp` messages' },
  satnogs: { kind: 'stub', why: 'not implemented' },
  notam: { kind: 'stub', why: 'not implemented' },
  'webcast-ocr': { kind: 'stub', why: 'not implemented' },
};

/** The hub events the leader forwards (what the `memory` rows list). */
export const FORWARDED_EVENTS: readonly RemoteEvent['type'][] = [...new Set(Object.values(CONNECTOR_SYNC).flatMap((r) => r.events ?? []))];

/** Connectors a follower re-reads from the cache when the leader reports a run. */
export const cacheConnectors = (): string[] => Object.entries(CONNECTOR_SYNC).filter(([, r]) => r.kind === 'cache').map(([id]) => id);

/** Feed a hub event from the leader into this tab's hub (the same setters the connectors call). */
export function applyRemoteEvent(hub: Hub, ev: RemoteEvent): void {
  switch (ev.type) {
    case 'dsn':
      if (!ev.snapshot || !Array.isArray(ev.snapshot.links)) return;
      hub.setDsn(ev.snapshot);
      applyDsnLinks(hub, ev.snapshot);
      return;
    case 'iss.fix': if (ev.fix) hub.setIssFix(ev.fix); return;
    case 'iss.telemetry': if (Array.isArray(ev.points)) hub.setTelemetry(ev.points); return;
    case 'iss.arrays': if (ev.arrays) hub.setArrays(ev.arrays); return;
  }
}

/** What the leader holds that a new tab needs at once. */
export function eventsOf(hub: Hub): RemoteEvent[] {
  const out: RemoteEvent[] = [];
  if (hub.dsn.links.length) out.push({ type: 'dsn', snapshot: hub.dsn });
  if (hub.issFix) out.push({ type: 'iss.fix', fix: hub.issFix });
  if (hub.telemetry.size) out.push({ type: 'iss.telemetry', points: [...hub.telemetry.values()] });
  if (hub.issArrays) out.push({ type: 'iss.arrays', arrays: hub.issArrays });
  return out;
}

/**
 * The health a follower shows: the leader's record for every connector that polls (status, last and next run, errors, limits), this
 * tab's own for the rest (`local` connectors run here). With the leader silent, its records carry a note saying so.
 */
export function mergeHealth(own: ConnectorHealth[], leader: ConnectorHealth[] | undefined, silentForMs?: number): ConnectorHealth[] {
  if (!leader) return own;
  const theirs = new Map(leader.map((h) => [h.id, h]));
  return own.map((h) => {
    const l = theirs.get(h.id);
    if (!l || CONNECTOR_SYNC[h.id]?.kind === 'local' || h.status === 'disabled') return h;
    return silentForMs === undefined ? l : { ...l, note: `the tab that polls has not answered for ${Math.round(silentForMs / 1000)} s${l.note ? `; ${l.note}` : ''}` };
  });
}
