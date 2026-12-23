// What the two Node hosts (node.ts and the Vite dev server) share: the store on this machine, the collector when this process may run one, and the
// lines that tell the operator what it does. Settings come from the environment:
//   RELAY_DATA_DIR   folder of relay.sqlite (default ~/.eyesinorbit, shared by every host and checkout on this machine)
//   RELAY_COLLECT    1 collects, 0 only reads the store (default: the host's choice); for further machines behind one address
//   RELAY_CONTACT    how to reach the operator, sent in the User-Agent to the sources (JPL asks for it)
import { createCollector, nextRuns, type Collector, type CollectorOptions } from './collector';
import { DEFAULT_USER_AGENT, type FetchLike } from './handler';
import type { RelayStore } from './store';
import { defaultStorePath, openSqliteStore } from './store-sqlite';

export interface HostOptions {
  env: Record<string, string | undefined>;
  /** collect when RELAY_COLLECT is not set */
  collectByDefault: boolean;
  fetch: FetchLike;
  log: (line: string) => void;
  /** clocks and timers of the collector, injected by tests */
  collector?: Pick<CollectorOptions, 'now' | 'monotonic' | 'timer' | 'random'>;
}

export interface RelayHost {
  /** null when the store cannot be opened: the shared sources then have no copy, and nothing is collected */
  store: RelayStore | null;
  userAgent: string;
  /** Starts the collector (if this process may collect). To be called once the server listens: a start that fails on a used port then asks nobody. */
  start(): void;
  stop(): void;
}

/** The User-Agent, with the contact when it is set and safe in a header (printable ASCII without parentheses, at most 200 characters). */
export function userAgentOf(contact: string | undefined): { userAgent: string; problem?: string } {
  const c = contact?.trim();
  if (!c) return { userAgent: DEFAULT_USER_AGENT, problem: "RELAY_CONTACT is not set: JPL's API policy asks for a contact (an address or a URL) in the User-Agent" };
  if (c.length > 200 || !/^[\x20-\x7e]+$/.test(contact!) || /[()\\]/.test(c)) return { userAgent: DEFAULT_USER_AGENT, problem: 'RELAY_CONTACT is ignored: use printable ASCII without parentheses, at most 200 characters' };
  return { userAgent: `${DEFAULT_USER_AGENT} (${c})` };
}

/** Anything but 1 and 0 (or nothing) is a mistake; it must not start requests. */
function mayCollect(v: string | undefined, byDefault: boolean, log: (line: string) => void): boolean {
  const s = v?.trim();
  if (!s) return byDefault;
  if (s !== '0' && s !== '1') log(`RELAY_COLLECT must be 0 or 1, not collecting`);
  return s === '1';
}

export function openRelayHost(opts: HostOptions): RelayHost {
  const log = (line: string): void => opts.log(`[relay] ${line}`);
  const { userAgent, problem } = userAgentOf(opts.env.RELAY_CONTACT);
  if (problem) log(problem);
  const path = defaultStorePath(opts.env.RELAY_DATA_DIR);
  const wanted = mayCollect(opts.env.RELAY_COLLECT, opts.collectByDefault, log);
  let store: RelayStore | null = null;
  let collector: Collector | undefined;
  try {
    store = openSqliteStore(path);
    const t = (opts.collector?.now ?? Date.now)();
    const next = nextRuns(store, undefined, t).map((r) => `${r.label} ${r.at <= t ? 'now' : new Date(r.at).toISOString()}`).join(', ');
    log(`store ${path}; ${wanted ? 'collecting (one process per store at a time)' : 'not collecting, reading only'}; next requests due: ${next}`);
    if (wanted) collector = createCollector({ store, fetch: opts.fetch, userAgent, log, ...opts.collector });
  } catch (e) {
    log(`the store ${path} cannot be used, nothing is collected: ${e instanceof Error ? e.message : String(e)}`);
    store?.close();
    store = null;
  }
  const open = store;
  let stopped = false;
  return {
    store,
    userAgent,
    start: () => void (stopped || collector?.start()),
    stop() {
      if (stopped) return;
      stopped = true;
      collector?.stop();
      open?.close();
    },
  };
}
