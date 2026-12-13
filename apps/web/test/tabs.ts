import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { bodies } from '../src/engine/connectors/bodies';
import { inProcessLock } from '../src/engine/net/lock';
import type { Connector } from '../src/engine/scheduler';
import { MemoryKv } from '../src/engine/store';
import type { LockManagerLike, TabChannel } from '../src/engine/leader';
import type { FromWorker, ToWorker, WorkerEvent } from '../src/workers/data.protocol';
import { createDataService, type DataService, type DataServiceOptions } from '../src/workers/data.service';

export const DSN_XML = readFileSync(new URL('./fixtures/dsn.xml', import.meta.url), 'utf8');
export const ISS_JSON = JSON.stringify({ timestamp: 1_800_000_000, latitude: 10, longitude: 20, altitude: 420, velocity: 27600, visibility: 'daylight', footprint: 4500 });

/** The Web Locks semantics the engine relies on: exclusive, FIFO queue, `ifAvailable`, `signal`, released when the callback settles. A tab's locks go with `kill`. */
export class FakeLocks {
  private held = new Map<string, string>();
  private tokens = new Map<string, object>();
  private losers = new Map<object, () => void>();
  private queue = new Map<string, { tab: string; grant: () => void; reject: (e: unknown) => void }[]>();
  private releasers = new Map<string, (() => void)[]>();

  view(tab: string): LockManagerLike {
    return {
      request: (name, opts, cb) => new Promise((resolve, reject) => {
        const grant = () => {
          const token = {};
          this.held.set(name, tab);
          this.tokens.set(name, token);
          let done = false;
          const release = () => {
            if (done) return;
            done = true;
            if (this.tokens.get(name) === token) {
              this.tokens.delete(name);
              this.held.delete(name);
              this.next(name);
            }
          };
          // taken by `steal`: the holder's request rejects with AbortError and its section no longer holds anything
          this.losers.set(token, () => { if (done) return; done = true; reject(new DOMException('stolen', 'AbortError')); });
          this.releasers.set(tab, [...(this.releasers.get(tab) ?? []), release]);
          Promise.resolve(cb({ name })).then((v) => { release(); resolve(v); }, (e) => { release(); reject(e); });
        };
        if (opts.steal) {
          const tok = this.tokens.get(name);
          this.tokens.delete(name);
          this.held.delete(name);
          if (tok) this.losers.get(tok)?.();
          return grant();
        }
        if (!this.held.has(name)) return grant();
        if (opts.ifAvailable) return void Promise.resolve(cb(null)).then(resolve, reject);
        const entry = { tab, grant, reject };
        this.queue.set(name, [...(this.queue.get(name) ?? []), entry]);
        opts.signal?.addEventListener('abort', () => {
          this.queue.set(name, (this.queue.get(name) ?? []).filter((e) => e !== entry));
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
    };
  }

  private next(name: string): void {
    const q = this.queue.get(name) ?? [];
    const e = q.shift();
    if (e) e.grant();
  }

  holder(name: string): string | undefined {
    return this.held.get(name);
  }

  /** the tab or its worker went away: its locks are freed, its queued requests dropped */
  kill(tab: string): void {
    for (const [name, q] of this.queue) this.queue.set(name, q.filter((e) => e.tab !== tab));
    for (const r of this.releasers.get(tab) ?? []) r();
    this.releasers.delete(tab);
  }
}

/** BroadcastChannel between tabs of one origin: delivers a clone to every other open channel of the same name, asynchronously. */
export class FakeBus {
  private open = new Map<string, Set<{ tab: string; ch: TabChannel }>>();
  muted = new Set<string>();
  log: { name: string; from: string; data: any }[] = [];

  forTab(tab: string): (name: string) => TabChannel {
    return (name) => {
      const entry = { tab, ch: undefined as unknown as TabChannel };
      const ch: TabChannel = {
        onmessage: null,
        postMessage: (data) => {
          if (this.muted.has(tab)) return;
          const copy = structuredClone(data);
          this.log.push({ name, from: tab, data: copy });
          for (const o of this.open.get(name) ?? []) {
            if (o !== entry && !this.muted.has(o.tab)) queueMicrotask(() => o.ch.onmessage?.({ data: structuredClone(copy) }));
          }
        },
        close: () => { this.open.get(name)?.delete(entry); },
      };
      entry.ch = ch;
      this.open.set(name, (this.open.get(name) ?? new Set()).add(entry));
      return ch;
    };
  }

  /** a channel that is not one of the tabs (a stranger, e.g. an older build) */
  stranger(name: string): TabChannel {
    return this.forTab('stranger')(name);
  }
}

export interface World {
  kv: MemoryKv;
  locks: FakeLocks;
  bus: FakeBus;
  withLock: ReturnType<typeof inProcessLock>;
}

export const newWorld = (kv: MemoryKv = new MemoryKv()): World => ({ kv, locks: new FakeLocks(), bus: new FakeBus(), withLock: inProcessLock() });

export interface Tab {
  id: string;
  service: DataService;
  fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  posted: FromWorker[];
  events: () => WorkerEvent[];
  rpc: (method: any, ...args: unknown[]) => Promise<any>;
  send: (msg: ToWorker) => void;
  /** requests whose url contains `part` */
  calls: (part: string) => number;
}

/** One tab: a data engine over the shared store, lock manager and channel. */
export function openTab(world: World, id: string, over: Partial<Omit<DataServiceOptions, 'connectors'>> & { answer?: (url: string) => Response; connectors?: Connector[]; build?: (deps: { credentials: any; withLock: any; fetch: typeof fetch }) => Connector[] } = {}): Tab {
  const posted: FromWorker[] = [];
  const answer = over.answer ?? ((url: string) => new Response(url.includes('dsn') ? DSN_XML : url.includes('wheretheiss') ? ISS_JSON : '{}', { status: 200 }));
  const fetchMock = vi.fn<typeof fetch>(async (input) => answer(String(input)));
  const { answer: _a, connectors, build, ...rest } = over;
  const service = createDataService({
    kv: world.kv, withLock: world.withLock, fetch: fetchMock, jitterMs: 0,
    connectors: (d) => (build ? build({ ...d, fetch: fetchMock }) : connectors ?? [bodies]),
    tabs: { locks: world.locks.view(id), channel: world.bus.forTab(id), tabId: id, requirePersistent: false },
    channel: world.bus.forTab(id),
    ...rest,
    post: (msg) => { posted.push(msg); },
  });
  let n = 0;
  const rpc = async (method: string, ...args: unknown[]) => {
    const rid = ++n;
    service.handle({ kind: 'rpc', id: rid, method, args } as ToWorker);
    for (let i = 0; i < 400; i++) {
      const r = posted.find((p) => p.kind === 'result' && p.id === rid);
      if (r && r.kind === 'result') {
        if (!r.ok) throw new Error(r.error.message);
        return r.value;
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    throw new Error(`no answer to ${method}`);
  };
  return {
    id, service, fetchMock, posted, rpc, send: (m) => service.handle(m),
    events: () => posted.flatMap((p) => (p.kind === 'event' ? [p.msg] : [])),
    calls: (part) => fetchMock.mock.calls.filter((c) => String(c[0]).includes(part)).length,
  };
}
