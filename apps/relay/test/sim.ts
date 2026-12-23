// A virtual world for the collector: a wall clock that can be set, a clock that cannot, timers and fake sources that answer after a while. No real time
// passes and nothing is sent anywhere.
import { createCollector, type Collector } from '../src/collector';
import { PLANS, type SourceId } from '../src/schedule';
import type { RelayStore } from '../src/store';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const T0 = Date.parse('2026-12-23T10:00:00Z');

export interface Sent {
  source: SourceId;
  key: string;
  url: string;
  /** on the clock nobody can set */
  start: number;
  end: number;
  init: RequestInit;
}
export type Answer = Response | 'hang' | 'unreachable';

const HOSTS: Record<string, SourceId> = { 'celestrak.org': 'celestrak', 'ssd.jpl.nasa.gov': 'horizons', 'mars.nasa.gov': 'mmgis', 'mast.stsci.edu': 'mast' };
export const sourceOf = (url: string): SourceId => HOSTS[new URL(url).host];

const GOOD: Record<SourceId, string> = {
  celestrak: '[{"OBJECT_NAME":"ISS (ZARYA)","NORAD_CAT_ID":25544,"MEAN_MOTION":15.5,"BSTAR":0.0001}]',
  horizons: JSON.stringify({ result: '$$SOE\n2461398.5, A.D. 2026-Dec-23 00:00, 1, 2, 3, 4, 5, 6,\n2461399.5, A.D. 2026-Dec-24 00:00, 1, 2, 3, 4, 5, 6,\n$$EOE' }),
  mmgis: '{"type":"FeatureCollection","features":[{"properties":{"sol":1,"lat":18.4,"lon":77.2}}]}', mast: '{"status":"COMPLETE","data":[]}',
};
export const good = (url: string): Response => new Response(GOOD[sourceOf(url)], { status: 200, headers: { 'content-type': 'application/json' } });

export class World {
  /** ms since the start, on the clock nobody can set */
  mono = 0;
  wallOffset = T0;
  sent: Sent[] = [];
  /** the most requests in flight at once, by source */
  peak: Partial<Record<SourceId, number>> = {};
  log: string[] = [];
  private flying: Partial<Record<SourceId, number>> = {};
  private events: { at: number; n: number; fn: () => void }[] = [];
  private n = 0;

  constructor(public answer: (url: string) => Answer = good, public latencyMs = 2000) {}

  now = (): number => this.mono + this.wallOffset;
  timer = (fn: () => void, ms: number): (() => void) => {
    const e = { at: this.mono + ms, n: this.n++, fn };
    this.events.push(e);
    return () => {
      const i = this.events.indexOf(e);
      if (i >= 0) this.events.splice(i, 1);
    };
  };

  fetch = (url: string, init: RequestInit): Promise<Response> => {
    const source = sourceOf(url);
    const s: Sent = { source, key: jobKey(url), url, start: this.mono, end: Infinity, init };
    this.sent.push(s);
    this.flying[source] = (this.flying[source] ?? 0) + 1;
    this.peak[source] = Math.max(this.peak[source] ?? 0, this.flying[source]!);
    return new Promise((resolve, reject) => {
      const finish = (fn: () => void) => () => {
        if (s.end !== Infinity) return;
        s.end = this.mono;
        this.flying[source]!--;
        fn();
      };
      init.signal!.addEventListener('abort', finish(() => reject(new DOMException('aborted', 'AbortError'))));
      const a = this.answer(url);
      if (a === 'hang') return;
      this.timer(finish(() => (a === 'unreachable' ? reject(new TypeError('fetch failed')) : resolve(a))), this.latencyMs);
    });
  };

  collector(store: RelayStore, owner: string, sources: SourceId[] = SOURCES): Collector {
    return createCollector({ store, owner, plans: sources.map((id) => PLANS[id]), fetch: this.fetch, userAgent: 'test', log: (l) => this.log.push(l), now: this.now, monotonic: () => this.mono, timer: this.timer, random: () => 0.5 });
  }

  /** the program (or the computer) stands still for `ms`: whatever became due meanwhile runs late, timers in their order */
  stall(ms: number): void {
    this.mono += ms;
  }

  /** lets promises that are ready run */
  static settle = (): Promise<void> => new Promise((r) => setImmediate(r));

  async advance(ms: number): Promise<void> {
    const end = this.mono + ms;
    await World.settle();
    for (;;) {
      let next = this.events[0];
      for (const e of this.events) if (e.at < next.at || (e.at === next.at && e.n < next.n)) next = e;
      if (!next || next.at > end) break;
      this.events.splice(this.events.indexOf(next), 1);
      this.mono = Math.max(this.mono, next.at);
      next.fn();
      await World.settle();
    }
    this.mono = end;
  }

  of(source: SourceId): Sent[] {
    return this.sent.filter((s) => s.source === source);
  }
}

/** the job a request belongs to: the URL without what changes from day to day */
function jobKey(url: string): string {
  const u = new URL(url);
  for (const k of ['START_TIME', 'STOP_TIME']) u.searchParams.delete(k);
  return u.href.replace(/%22min%22%3A\d+/, '');
}

/** the most requests of a source in any 24 h */
export function busiestDay(sent: Sent[]): number {
  let most = 0;
  let from = 0;
  sent.forEach((s, i) => {
    while (sent[from].start <= s.start - DAY) from++;
    most = Math.max(most, i - from + 1);
  });
  return most;
}

/** the shortest time from the end of one request to the start of the next */
export const shortestGap = (sent: Sent[]): number => sent.slice(1).reduce((m, s, i) => Math.min(m, s.start - sent[i].end), Infinity);

/** the shortest time between two requests for the same job, by key */
export function jobGaps(sent: Sent[]): Map<string, number> {
  const last = new Map<string, number>();
  const gaps = new Map<string, number>();
  for (const s of sent) {
    const p = last.get(s.key);
    if (p !== undefined) gaps.set(s.key, Math.min(gaps.get(s.key) ?? Infinity, s.start - p));
    last.set(s.key, s.start);
  }
  return gaps;
}

export const perDay = (sent: Sent[], days: number): number[] => Array.from({ length: days }, (_, d) => sent.filter((s) => s.start >= d * DAY && s.start < (d + 1) * DAY).length);
export const SOURCES = Object.keys(PLANS) as SourceId[];
