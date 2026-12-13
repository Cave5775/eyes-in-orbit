import type { ClientMessage, CredentialInfo } from '@eio/core';
import type { MinorPlanetIndex, MinorPlanetStatus, StorageInfo } from '../api/types';
import { ArchiveImagesService } from '../engine/archive';
import { engineConfig, type EngineConfig } from '../engine/config';
import { defaultConnectors } from '../engine/connectors/all';
import { syncLaunchEntities } from '../engine/connectors/launchlibrary';
import {
  CREDIT, MPCORB_META_KEY, downloadMinorPlanets, mpcorbChunkKey, storedMinorPlanets, type StoredMeta,
} from '../engine/connectors/minor-planets';
import { TextureService } from '../engine/textures';
import { searchNews } from '../engine/connectors/snapi';
import { readTraverse } from '../engine/connectors/surface-sites';
import { CREDENTIAL_FIELDS, Credentials } from '../engine/credentials';
import { DescribeService } from '../engine/describe/service';
import { Http, LimitedError } from '../engine/http';
import { Hub } from '../engine/hub';
import { Limiter } from '../engine/net/limiter';
import { webLocks } from '../engine/net/lock.browser';
import type { WithLock } from '../engine/net/lock';
import { defaultUpstreams, setAppBase, setUpstreams } from '../engine/net/upstream';
import { Scheduler, type Connector } from '../engine/scheduler';
import { EntitySearch } from '../engine/search';
import { createQuotaRelief } from '../engine/store/quota-relief';
import { watchWrites } from '../engine/store/write-watch';
import { PRUNE_KEEP_PREFIXES, PRUNE_MAX_AGE_MS, openKv, readOnlyKv, type KvStore } from '../engine/store';
import { TabSync, browserTabs, type TabsOptions } from '../engine/tab-sync';
import { TelemetryService } from '../engine/telemetry';
import { TileService } from '../engine/tiles';
import {
  HEALTH_THROTTLE_MS, MAX_TOPICS, RPC_METHODS, type FromWorker, type RpcError, type RpcMethod, type ToWorker, type WorkerEvent,
} from './data.protocol';

/** The part of a BroadcastChannel the service uses. */
export interface ChannelLike {
  postMessage(msg: unknown): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export interface DataServiceOptions {
  /** deliver a message to the page (with the buffers to hand over) */
  post(msg: FromWorker, transfer?: Transferable[]): void;
  /** a ready store (tests); default: IndexedDB `eio`, or memory when the browser refuses */
  kv?: KvStore;
  config?: Partial<EngineConfig>;
  fetch?: typeof fetch;
  /** the lock around each source's limiter state (default Web Locks) */
  withLock?: WithLock;
  /** absolute URL of the app root, which a relative relay base resolves against (the worker passes origin + BASE_URL) */
  appBase?: string;
  /** replaces the connector list (tests) */
  connectors?: (deps: { credentials: Credentials; withLock: WithLock }) => Connector[];
  /** `navigator.storage` (tests pass a stub). `persist` is deliberately absent: only a window may ask for it (`lib/persist-storage.ts`); a worker only reads `persisted()` */
  storage?: Pick<StorageManager, 'persisted' | 'estimate'>;
  /** BroadcastChannel factory for credential changes between tabs (default the browser's; tests pass a fake, `null` turns it off) */
  channel?: ((name: string) => ChannelLike) | null;
  /** replaces the request-limit table (tests; default the real one) */
  limits?: ConstructorParameters<typeof Limiter>[1] extends infer O ? (O extends { limits?: infer L } ? L : never) : never;
  /** how this tab finds the others (Web Locks and a channel): only one tab polls, the rest show its data. Default the browser's; `null` = every tab polls for itself (also the case with a memory store) */
  tabs?: TabsOptions | null;
  /** random start jitter of the connectors (default 1 s) */
  jitterMs?: number;
  /** the smallest MPCORB download that counts as the real file (tests use a 20-line sample) */
  minOrbits?: number;
}

export interface DataService {
  /** feed one message from the page */
  handle(msg: ToWorker): void;
  /** the engine is built and the scheduler started (rejects when it cannot start) */
  ready: Promise<void>;
  /** stop the connectors and close the store */
  stop(): Promise<void>;
}

const MP_BEAT_MS = 10_000;
const MP_REMOTE_MS = 30_000;

const rpcError = (err: unknown): RpcError => {
  if (err instanceof LimitedError) return { message: err.message, name: err.name, limited: true, retryAt: err.retryAt };
  if (err instanceof Error) return { message: err.message, name: err.name };
  return { message: String(err) };
};

const int = (v: unknown, fallback?: number): number | undefined => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : fallback;
};

/**
 * The browser data engine behind one message port: builds what the former Fastify server built (store, limiter with Web Locks, Http,
 * Hub, Scheduler with every connector, credentials, describe, archive images, telemetry, search) and serves the page the way the
 * server's REST routes and `/stream` did. The worker entry (`data.worker.ts`) is `createDataService` plus `onmessage`.
 *
 * Telemetry ingest and clear are not reachable from here: only the read side (`ascent`) is part of the protocol.
 */
export function createDataService(opts: DataServiceOptions): DataService {
  const withLock = opts.withLock ?? webLocks();
  const config = engineConfig(opts.config);
  const prevUpstreams = setUpstreams(defaultUpstreams({ relayBase: config.relayBase, celestrakDirect: config.celestrakDirect, ll2Base: config.ll2Base }));
  const prevBase = opts.appBase !== undefined ? setAppBase(opts.appBase) : undefined;

  const hub = new Hub();
  let kv!: KvStore;
  let watched: ReturnType<typeof watchWrites> | undefined;
  let mpGone = false;
  let closeKv: (() => void) | undefined;
  let storage: StorageInfo = { persistent: false };
  let scheduler!: Scheduler;
  let credentials!: Credentials;
  let describe!: DescribeService;
  let archive!: ArchiveImagesService;
  let telemetry!: TelemetryService;
  let http!: Http;
  let tiles!: TileService;
  let limiter!: Limiter;
  let textures!: TextureService;
  let sync!: TabSync;
  const search = new EntitySearch(hub);

  // ---- push (the old /stream)
  let started = false;
  const topics = new Set<string>();
  const emit = (msg: WorkerEvent) => {
    // a payload that cannot be cloned must not escape into the hub listener that called us (and stop its other listeners)
    try {
      opts.post({ kind: 'event', msg });
    } catch (err) {
      console.warn(`[data] could not send ${msg.type}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const emitIf = (msg: WorkerEvent, topic?: string) => { if (started && (!topic || topics.has(topic))) emit(msg); };
  let healthTimer: ReturnType<typeof setTimeout> | undefined;
  const ownHealth = async () => sync.health(await hub.healthList());
  const pushHealth = async () => emit({ type: 'health', connectors: await ownHealth() });
  const listeners: [Parameters<Hub['on']>[0], (p: never) => void][] = [];
  const listen = <K extends Parameters<Hub['on']>[0]>(event: K, fn: (p: never) => void) => {
    hub.on(event, fn as never);
    listeners.push([event, fn]);
  };

  // ---- minor planets (opt-in download)
  let mp: MinorPlanetStatus = { state: 'none' };
  let mpRun: Promise<MinorPlanetStatus> | undefined;
  let mpCtl: AbortController | undefined;
  /** what another tab's download last said; a tab that stops sending (closed mid-download) stops counting after a while */
  let mpRemote = false;
  let mpExpiry: ReturnType<typeof setTimeout> | undefined;
  const showMp = (status: MinorPlanetStatus) => {
    mp = status;
    emitIf({ type: 'minorPlanets', status });
  };
  const setMp = (status: MinorPlanetStatus) => {
    showMp(status);
    sync?.publishMp(status);
  };
  const mpNow = async (): Promise<MinorPlanetStatus> => (mpRun || mpRemote ? mp : await mpStored());
  const onRemoteMp = (status: MinorPlanetStatus) => {
    if (mpRun) return;
    clearTimeout(mpExpiry);
    mpRemote = status.state === 'downloading';
    showMp(status);
    if (mpRemote) mpExpiry = setTimeout(() => { mpRemote = false; void mpStored().then(showMp, () => undefined); }, MP_REMOTE_MS);
  };
  const mpStored = async (): Promise<MinorPlanetStatus> => {
    const s = await storedMinorPlanets(kv);
    return s ? { state: 'ready', count: s.meta.count, fetchedAt: s.fetchedAt } : { state: 'none' };
  };

  const minorPlanetsDownload = async (o?: { force?: boolean }): Promise<MinorPlanetStatus> => {
    // a download that is being aborted (the layer was just turned off) is waited for: a switch back on starts a fresh one
    while (mpRun) {
      if (!mpCtl?.signal.aborted) return mpRun;
      await mpRun.catch(() => undefined);
    }
    mpGone = false;
    const ctl = (mpCtl = new AbortController());
    const mpBeat = setInterval(() => sync?.publishMp(mp), MP_BEAT_MS); // the other tabs expire a download they stop hearing about
    const run = (async (): Promise<MinorPlanetStatus> => {
      const before = await mpStored();
      try {
        await downloadMinorPlanets({
          store: kv, limiter, withLock, offline: config.offline || http.offline, signal: ctl.signal, fetch: opts.fetch, minOrbits: opts.minOrbits,
          onPhase: (phase) => setMp({ ...(mpGone ? {} : before), state: 'downloading', phase }),
        }, { force: o?.force });
        setMp(await mpStored());
      } catch (err) {
        // a layer turned off is not a failure: back to what is stored
        setMp(ctl.signal.aborted ? await mpStored() : { ...(await mpStored()), state: 'failed', error: err instanceof Error ? err.message : String(err) });
      }
      return mp;
    })().finally(() => { mpRun = undefined; mpCtl = undefined; clearInterval(mpBeat); });
    return (mpRun = run);
  };

  const minorPlanetIndex = async (): Promise<MinorPlanetIndex | null> => {
    const s = await storedMinorPlanets(kv);
    if (!s) return null;
    const m = s.meta;
    return {
      count: m.count, chunkSize: m.chunkSize,
      chunks: m.chunkBytes.map((_, k) => ({
        chunk: k, count: k < m.chunks - 1 ? m.chunkSize : m.count - k * m.chunkSize,
        hFirst: k === 0 ? m.hMin ?? null : null, hLast: k === m.chunks - 1 ? m.hMax ?? null : null,
      })),
      fetchedAt: s.fetchedAt, stale: Date.now() - s.fetchedAt >= s.ttlMs, skipped: m.skipped,
      epochMin: m.epochMin ?? null, epochMax: m.epochMax ?? null, credit: CREDIT,
    };
  };

  /** the chunk's bytes (an `MPCB` container) as the store holds them, alone in their buffer so the page gets them without a copy */
  const minorPlanetChunk = async (k: number): Promise<Uint8Array> => {
    const meta = (await kv.get<StoredMeta>(MPCORB_META_KEY))?.value;
    const row = meta && Number.isInteger(k) && k >= 0 && k < meta.chunks ? await kv.getBlob(mpcorbChunkKey(meta.gen, k)) : undefined;
    if (!meta || !row || row.data.length !== meta.chunkBytes[k]) throw new Error(`minor planet chunk ${k} is not stored`);
    const d = row.data;
    return d.byteOffset === 0 && d.buffer.byteLength === d.byteLength ? d : d.slice();
  };

  const credentialStatus = (): Promise<CredentialInfo[]> => credentials.status();

  const readEstimate = async (): Promise<void> => {
    try {
      const e = await opts.storage?.estimate();
      if (e) storage = { ...storage, usageBytes: e.usage, quotaBytes: e.quota };
    } catch { /* an estimate is a courtesy */ }
    try {
      // the page asks for persistence and its grant may arrive after this worker started: read it again each time
      const persisted = await opts.storage?.persisted?.();
      if (persisted !== undefined) storage = { ...storage, persisted };
    } catch { /* ignore */ }
  };

  // ---- RPC: one case per Api method
  const call = async (method: RpcMethod, args: unknown[]): Promise<{ value: unknown; transfer?: Transferable[] }> => {
    const a = args as any[];
    switch (method) {
      case 'entities': {
        const [since, page] = a;
        return { value: search.page({ since: int(since), limit: int(page?.limit), offset: int(page?.offset) }) };
      }
      case 'search': return { value: search.search(String(a[0] ?? ''), Math.min(int(a[1], 20)!, 100)) };
      case 'match': return { value: search.match(String(a[0] ?? '')) };
      case 'launches': return { value: hub.launches };
      case 'dsn': return { value: hub.dsn };
      case 'news': {
        const o = (a[0] ?? {}) as { entity?: string; q?: string; limit?: number };
        const limit = Math.min(int(o.limit, 20)!, 50);
        let q = o.q?.trim();
        if (!q && o.entity) {
          const rec = hub.graph.get(o.entity);
          if (!rec) throw new Error(`unknown entity ${o.entity}`);
          q = rec.links?.newsQuery ?? rec.name;
        }
        return { value: q ? await searchNews(http, q, limit) : hub.articles.slice(0, limit) };
      }
      case 'describe': {
        const rec = hub.graph.get(String(a[0]));
        if (!rec) throw new Error(`unknown entity ${a[0]}`);
        return { value: await describe.describe(rec) };
      }
      case 'archiveImages': {
        const [observatory, body] = a;
        if (!observatory || !body || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(body)) throw new Error('observatory=<entity id> and body=<body id, e.g. JUPITER> are required');
        const rec = hub.graph.get(observatory);
        if (!rec) throw new Error(`unknown entity ${observatory}`);
        return { value: await archive.get(rec, body) };
      }
      case 'iss': return { value: { fix: hub.issFix, telemetry: [...hub.telemetry.values()], arrays: hub.issArrays } };
      case 'health': {
        await readEstimate(); // the estimate moves while the app runs
        // a failed store write (any caller) shows as the storage error until the next write succeeds
        const failing = watched?.writeError;
        return { value: { serverTime: Date.now(), entityCount: hub.graph.size, connectors: await ownHealth(), storage: failing && !storage.error ? { ...storage, error: failing } : storage } };
      }
      case 'ascent': return { value: telemetry.series(String(a[0])) ?? null };
      case 'traverse': return { value: (await readTraverse(kv, String(a[0]))) ?? null };
      case 'minorPlanetIndex': return { value: await minorPlanetIndex() };
      case 'minorPlanetChunk': {
        const bytes = await minorPlanetChunk(Number(a[0]));
        return { value: bytes, transfer: [bytes.buffer as ArrayBuffer] };
      }
      case 'tile': {
        const t = await tiles.get(a[0]);
        // a copy of its own (two callers may share one download), handed over without a second copy
        const d = t.bytes.slice();
        return { value: { bytes: d, type: t.type }, transfer: [d.buffer as ArrayBuffer] };
      }
      case 'bodyTexture': {
        const bytes = a[1] ? await textures.preview(String(a[0])) : await textures.get(String(a[0]));
        return bytes ? { value: bytes, transfer: [bytes] } : { value: null };
      }
      case 'minorPlanetsStatus': return { value: await mpNow() };
      case 'minorPlanetsDownload': return { value: await minorPlanetsDownload(a[0]) };
      case 'minorPlanetsCancel':
        mpCtl?.abort(new Error('stopped'));
        return { value: undefined };
      case 'credentials': return { value: await credentialStatus() };
      case 'saveCredentials':
        await credentials.update(a[0]);
        return { value: await credentialStatus() };
      case 'clearCredentials':
        await credentials.update(Object.fromEntries(CREDENTIAL_FIELDS.map((f) => [f.key, null])));
        return { value: await credentialStatus() };
    }
  };

  // ---- credentials changed in this tab or another
  const applyCredentialChange = (connectors: string[]): void => {
    // the DISCOS feed shows stub or idle by whether a token is set; the connectors whose settings moved run again at once
    describe.syncHealth().catch(() => undefined);
    connectors.forEach((id) => void scheduler.refresh(id));
  };
  let channel: ChannelLike | undefined;
  const makeChannel = opts.channel === undefined ? (typeof BroadcastChannel === 'undefined' ? null : (n: string) => new BroadcastChannel(n) as unknown as ChannelLike) : opts.channel;

  // ---- startup
  const init = async (): Promise<void> => {
    let inner: KvStore;
    if (opts.kv) inner = opts.kv;
    else {
      // a full store frees tiles, textures and the minor-planet set, in that order, instead of failing every write
      const opened = await openKv({
        onQuotaExceeded: createQuotaRelief({
          store: () => kv,
          onMinorPlanetsChanged: () => {
            // a download that runs shows no stored counts any more (the old set is gone); one that does not shows what is stored
            if (mpRun) { mpGone = true; setMp({ state: mp.state, ...(mp.phase ? { phase: mp.phase } : {}) }); } else void mpStored().then(setMp, () => undefined);
          },
          // the download holds this lock; a small write that finds it taken leaves every minor-planet row alone
          tryLock: typeof navigator !== 'undefined' && navigator.locks
            ? <T>(name: string, fn: () => Promise<T>) => navigator.locks.request(name, { ifAvailable: true }, async (lock) => (lock ? await fn() : undefined)) as Promise<T | undefined>
            : undefined,
        }),
      });
      inner = opened.kv;
      closeKv = () => (inner as unknown as { close?: () => void }).close?.();
      storage = { persistent: opened.persistent, ...(opened.error ? { error: opened.error } : {}) };
    }
    kv = watched = watchWrites(inner);
    await readEstimate();
    try {
      // the last good CelesTrak and MPCORB downloads are kept at any age (celestrak may stay unreachable for weeks)
      await kv.prune(PRUNE_MAX_AGE_MS, Date.now(), PRUNE_KEEP_PREFIXES);
    } catch (err) {
      console.warn(`[data] startup prune failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (makeChannel) {
      const ch = (channel = makeChannel('eio:credentials'));
      ch.onmessage = (ev) => {
        const list = (ev.data as { connectors?: unknown } | null)?.connectors;
        if (Array.isArray(list)) applyCredentialChange(list.filter((c): c is string => typeof c === 'string' && c.length < 64));
      };
    }
    limiter = new Limiter(kv, { withLock, ...(opts.limits ? { limits: opts.limits } : {}) });
    http = new Http(kv, { offline: config.offline, fetch: opts.fetch, limiter });
    textures = new TextureService({ store: kv, limiter, fetch: opts.fetch, offline: config.offline });
    credentials = new Credentials({
      store: kv, limiter,
      onChange: (r) => {
        applyCredentialChange(r.connectors);
        // the other tabs run their own engine over the same store: tell them which connectors moved (never a value)
        try {
          channel?.postMessage({ connectors: r.connectors });
        } catch { /* a closed channel: the other tabs pick the change up at their next run */ }
      },
    });
    tiles = new TileService({ store: kv, limiter, fetch: opts.fetch, offline: config.offline });
    void tiles.trimAll(); // the close-up tile caps once at startup, off the startup path
    describe = new DescribeService({ store: kv, http, config, hub, credentials });
    archive = new ArchiveImagesService({ store: kv, http });
    telemetry = new TelemetryService({ hub, store: kv, refresh: () => { syncLaunchEntities(hub); hub.flush(); } });
    await telemetry.load().catch(() => 0);

    const connectors = opts.connectors?.({ credentials, withLock }) ?? defaultConnectors({ credentials, withLock, fetch: opts.fetch, minOrbits: opts.minOrbits });
    const off = new Set(config.disabledConnectors);
    for (const id of off) Object.assign(hub.healthOf(id), { status: 'disabled', note: 'disabled by configuration' });

    // the first pass reads the cache only: never the network, and no write to the real store
    const roStore = readOnlyKv(kv);
    const hydrateHttp = new Http(roStore, { offline: config.offline, fetch: opts.fetch, cacheOnly: true, limiter: new Limiter(roStore, { withLock }) });
    // one tab polls (the leader); the others read what it fetched. A lone tab, or no coordination available, leads at once.
    sync = new TabSync({
      hub, persistent: storage.persistent, onHealth: () => { if (started) void pushHealth(); }, onRemoteMp, onStoreChanged: () => { if (!mpRun && !mpRemote) void mpStored().then(showMp, () => undefined); },
    }, opts.tabs === undefined ? browserTabs() : opts.tabs);
    const role = await sync.start();
    scheduler = new Scheduler({
      hub, config, store: kv, http, hydrate: { http: hydrateHttp, store: roStore }, follower: role === 'follower', onRan: (id, shared) => sync.announceRan(id, shared),
    }, connectors.filter((c) => !off.has(c.id)), opts.jitterMs);
    sync.bind(scheduler); // the role as it is now, also when the lock came before the scheduler existed
    mp = await mpStored();

    listen('entities.changed', (e: { ids: string[]; at: number }) => emitIf({ type: 'entities.changed', ids: e.ids, at: e.at }));
    listen('launches', (launches) => emitIf({ type: 'launches', launches } as WorkerEvent));
    listen('news', (articles) => emitIf({ type: 'news', articles } as WorkerEvent));
    listen('dsn', (snapshot) => emitIf({ type: 'dsn', snapshot } as WorkerEvent));
    listen('iss.fix', (fix) => emitIf({ type: 'iss.fix', fix } as WorkerEvent, 'iss'));
    listen('iss.telemetry', (points) => emitIf({ type: 'iss.telemetry', points } as WorkerEvent, 'iss'));
    listen('iss.arrays', (arrays) => emitIf({ type: 'iss.arrays', arrays } as WorkerEvent, 'iss'));
    listen('health', () => {
      // the same 2 s throttle as the server's stream: a burst of connector runs is one message
      healthTimer ??= setTimeout(() => {
        healthTimer = undefined;
        if (started) void pushHealth();
      }, HEALTH_THROTTLE_MS);
    });

    await scheduler.start();
    sync.attach();
  };

  const ready = init();
  let fatal = false;
  ready.catch((err) => {
    fatal = true;
    sync?.stop(); // the leader lock must not stay with an engine that does not run
    opts.post({ kind: 'fatal', error: err instanceof Error ? err.message : String(err) });
  });

  // ---- one consumer: the page
  const onClient = (msg: ClientMessage): void => {
    if (!Array.isArray(msg?.topics)) return;
    for (const topic of msg.topics.filter((t) => typeof t === 'string' && t.length <= 64)) {
      if (msg.op === 'subscribe' && !topics.has(topic) && topics.size < MAX_TOPICS) {
        topics.add(topic);
        hub.subscribe(topic);
        sync.setTopics(topics);
        if (topic === 'iss') {
          if (hub.issFix) emit({ type: 'iss.fix', fix: hub.issFix });
          if (hub.telemetry.size) emit({ type: 'iss.telemetry', points: [...hub.telemetry.values()] });
          if (hub.issArrays) emit({ type: 'iss.arrays', arrays: hub.issArrays });
        }
      } else if (msg.op === 'unsubscribe' && topics.delete(topic)) {
        hub.unsubscribe(topic);
        sync.setTopics(topics);
      }
    }
  };

  const releaseTopics = (): void => {
    for (const t of topics) hub.unsubscribe(t);
    topics.clear();
    sync?.setTopics(topics);
  };

  const dispatch = async (msg: ToWorker): Promise<void> => {
    switch (msg.kind) {
      case 'start':
        started = true;
        emit({ type: 'hello', serverTime: Date.now(), entityCount: hub.graph.size });
        await pushHealth();
        if (hub.launches.length) emit({ type: 'launches', launches: hub.launches });
        if (hub.articles.length) emit({ type: 'news', articles: hub.articles });
        if (hub.dsn.links.length) emit({ type: 'dsn', snapshot: hub.dsn });
        emit({ type: 'minorPlanets', status: await mpNow() });
        return;
      case 'stop':
        started = false;
        releaseTopics();
        return;
      case 'client':
        onClient(msg.msg);
        return;
      case 'visibility':
        sync.setVisible(msg.visible === true);
        return;
      case 'rpc': {
        if (!RPC_METHODS.includes(msg.method)) {
          opts.post({ kind: 'result', id: msg.id, ok: false, error: { message: `unknown method ${String(msg.method)}` } });
          return;
        }
        try {
          const r = await call(msg.method, Array.isArray(msg.args) ? msg.args : []);
          try {
            opts.post({ kind: 'result', id: msg.id, ok: true, value: r.value }, r.transfer);
          } catch (err) {
            // the answer could not be cloned: say so instead of leaving the call waiting
            opts.post({ kind: 'result', id: msg.id, ok: false, error: rpcError(err) });
          }
        } catch (err) {
          opts.post({ kind: 'result', id: msg.id, ok: false, error: rpcError(err) });
        }
      }
    }
  };

  return {
    ready,
    handle(msg) {
      if (fatal) {
        if (msg.kind === 'rpc') opts.post({ kind: 'result', id: msg.id, ok: false, error: { message: 'the data engine did not start' } });
        return;
      }
      void ready.then(() => dispatch(msg), () => undefined);
    },
    async stop() {
      await ready.catch(() => undefined);
      clearTimeout(healthTimer);
      mpCtl?.abort(new Error('stopped'));
      scheduler?.stop();
      sync?.stop();
      clearTimeout(mpExpiry);
      for (const [e, fn] of listeners) hub.off(e, fn as never);
      releaseTopics();
      channel?.close();
      closeKv?.();
      setUpstreams(prevUpstreams);
      if (opts.appBase !== undefined) setAppBase(prevBase);
    },
  };
}
