import { describe, expect, it } from 'vitest';
import { DEFAULT_BODY_LIST, WINDOW_YEARS, mastTargetOf } from '@eio/core';
import { PLANS } from '../../relay/src/schedule';
import { celestrakShape, horizonsShape, mastShape, mmgisShape } from '../../relay/src/shapes';
import { openSqliteStore } from '../../relay/src/store-sqlite';
import { CELESTRAK_GROUPS, HORIZONS_TARGETS, MAST_TARGETS, MAST_WINDOW_YEARS } from '../../relay/src/shapes-data';
import { createRelay, matchAllowed } from '../../relay/src/handler';
import { mastUrl } from '../src/engine/archive';
import { engineConfig } from '../src/engine/config';
import { FETCH_ORDER, celestrakUrl } from '../src/engine/connectors/celestrak';
import { activeTargets, horizonsSpecOf } from '../src/engine/connectors/dsn-targets';
import { horizonsUrl } from '../src/engine/connectors/horizons';
import { BODY_TARGETS, activeBodyTargets, bodyUrl } from '../src/engine/connectors/horizons-bodies';
import { MMGIS_URL } from '../src/engine/connectors/surface-sites';
import { Hub } from '../src/engine/hub';

const DAY = 86_400_000;
/** the MAST names the app can ask for: those of its own bodies */
const mastTargets = DEFAULT_BODY_LIST.map((b) => mastTargetOf(b.id)).filter((t): t is string => t !== null);
const shapeOf = (url: string) => {
  const e = matchAllowed(url, 'GET');
  return e?.shared ? e.shared.shape(new URL(e.href), SERVER_NOW) : undefined;
};
// the minutes where it matters: just after 00:00 UTC, midday, just before the next midnight
const MOMENTS = ['2026-12-13T00:00:00Z', '2026-12-13T12:00:00Z', '2026-12-13T23:59:00Z'].map(Date.parse);
let SERVER_NOW = MOMENTS[0];

/** every URL the connectors really build at `now` */
function realUrls(now: number): Record<string, string[]> {
  return {
    horizons: [
      ...activeTargets().map(([, t]) => horizonsUrl(t.horizons, now, horizonsSpecOf(t))),
      ...activeBodyTargets(now).map((t) => bodyUrl(t, now)),
    ],
    celestrak: FETCH_ORDER.map(celestrakUrl),
    mmgis: Object.values(MMGIS_URL),
    mast: ['HST', 'JWST'].flatMap((c) => mastTargets.map((t) => mastUrl(c, t, now - WINDOW_YEARS * 365.25 * DAY))),
  };
}

describe('the relay accepts every request the app makes, at any time of the day', () => {
  for (const at of MOMENTS) {
    it(`at ${new Date(at).toISOString()}`, async () => {
      SERVER_NOW = at;
      const urls = realUrls(at);
      expect(urls.horizons.length).toBeGreaterThan(70);
      for (const [source, list] of Object.entries(urls)) {
        for (const u of list) {
          const entry = matchAllowed(u, 'GET');
          expect(entry?.shared?.source, u).toBe(source);
          expect(shapeOf(u), u).toBeTruthy();
        }
      }
    });
  }

  it('also accepts a visitor whose clock is a day off (the minutes around midnight)', async () => {
    SERVER_NOW = MOMENTS[2];
    for (const shift of [-DAY, DAY]) for (const u of realUrls(MOMENTS[2] + shift).horizons) expect(shapeOf(u), u).toBeTruthy();
    for (const shift of [-2 * DAY, 2 * DAY]) for (const u of realUrls(MOMENTS[2] + shift).horizons.slice(0, 5)) expect(shapeOf(u), u).toBeNull();
  });

  it('through the whole relay: every one of those URLs is answered 200 (from a filled store), none is refused', async () => {
    const at = MOMENTS[1];
    const urls = realUrls(at);
    // the store as it is once the collector has run every job; the job's own key is the body
    const store = openSqliteStore(':memory:');
    store.transact((tx) => {
      for (const p of Object.values(PLANS)) for (const j of p.jobs) tx.putAnswer(j.key, { contentType: 'application/json', body: new TextEncoder().encode(j.key), storedAt: at });
    });
    const relay = createRelay({ store, now: () => at, fetch: async () => { throw new Error('no upstream call'); } });
    for (const [source, list] of Object.entries(urls)) {
      for (const u of list) {
        const res = await relay(new Request(`http://app.test/relay?url=${encodeURIComponent(u)}`));
        expect(res.status, `${source} ${u}`).toBe(200);
      }
    }
    store.close();
  });

  it('what the server collects is exactly what the connectors ask for, URL by URL, on any day', () => {
    // day by day around the end of the Dimorphos record (2027-06-30), and over the coming years
    const end = Date.parse('2027-06-30T12:00:00Z');
    const days = [...[0, 1, 40, 400, 800, 1500, 3000].map((d) => MOMENTS[1] + d * DAY), ...Array.from({ length: 60 }, (_, i) => end + (i - 50) * DAY)];
    const sizes = new Set<number>();
    for (const now of days) {
      const urls = realUrls(now);
      for (const [source, list] of Object.entries(urls)) {
        const server = PLANS[source as keyof typeof PLANS].jobs.filter((j) => j.activeAt?.(now) ?? true).map((j) => new URL(j.url(now)).href).sort();
        if (source === 'horizons') sizes.add(server.length);
        expect(server, source).toEqual([...new Set(list.map((u) => new URL(u).href))].sort());
      }
    }
    expect([...sizes].sort()).toEqual([79, 80]);
  });
});

describe('the relay data lists equal the engine tables', () => {
  it('Horizons targets: the probes and the bodies', () => {
    const DAYMS = DAY;
    const rows = new Map<string, readonly unknown[]>();
    for (const [, t] of activeTargets()) {
      const s = horizonsSpecOf(t);
      const r = [t.horizons, s.center, s.stepMin, s.pastDays * DAYMS, s.futureDays * DAYMS];
      rows.set(r.join('|'), r);
    }
    for (const t of BODY_TARGETS) {
      const r = [t.horizons, t.center, t.stepMin, Math.round(t.pastDays * DAYMS), Math.round(t.futureDays * DAYMS)];
      rows.set(r.join('|'), r);
    }
    expect([...HORIZONS_TARGETS].map((r) => r.join('|')).sort()).toEqual([...rows.keys()].sort());
  });

  it('CelesTrak groups', () => {
    expect([...CELESTRAK_GROUPS].sort()).toEqual([...FETCH_ORDER].sort());
  });
});

describe('made-up requests are refused', () => {
  SERVER_NOW = MOMENTS[1];
  const base = new URL(horizonsUrl('-61', MOMENTS[1]));
  const withParam = (k: string, v: string | null) => {
    const u = new URL(base);
    if (v === null) u.searchParams.delete(k);
    else u.searchParams.set(k, v);
    return u.href;
  };
  it('Horizons: another command, centre, step, window, an extra, a missing or a repeated parameter', () => {
    SERVER_NOW = MOMENTS[1];
    expect(shapeOf(base.href)).toBeTruthy();
    for (const bad of [
      withParam('COMMAND', "'999999'"), withParam('CENTER', "'500@1'"), withParam('STEP_SIZE', "'31 m'"), withParam('STEP_SIZE', "'30 min'"), withParam('START_TIME', "'2026-12-13 00:01'"),
      withParam('STOP_TIME', "'2030-01-01 00:00'"), withParam('OBJ_DATA', 'YES'), withParam('MAKE_EPHEM', null), withParam('EPHEM_TYPE', 'ELEMENTS'), withParam('format', 'text'),
      `${base.href}&extra=1`, `${base.href}&COMMAND='-61'`, withParam('COMMAND', '-61'),
      `${base.origin}/api/horizons.api/x${base.search}`, 'https://ssd.jpl.nasa.gov/api/horizons.api',
      // a plausible window of the wrong day
      horizonsUrl('-61', MOMENTS[1] + 3 * DAY), horizonsUrl('-61', MOMENTS[1] - 3 * DAY),
    ]) expect(shapeOf(bad), bad).toBeNull();
    expect(matchAllowed(base.href, 'POST')).toBeNull(); // the app only reads
  });

  it('CelesTrak: an unknown group, another format, extra parameters', () => {
    for (const bad of [
      'https://celestrak.org/NORAD/elements/gp.php?GROUP=nope&FORMAT=json', 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=csv',
      'https://celestrak.org/NORAD/elements/gp.php?GROUP=active', 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json&x=1',
      'https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=json', 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&GROUP=active&FORMAT=json',
    ]) expect(celestrakShape(new URL(bad), 0), bad).toBeNull();
    expect(celestrakShape(new URL(celestrakUrl('active')), 0)).toBe('celestrak active');
  });

  it('MMGIS: only the two files, no query', () => {
    expect(mmgisShape(new URL(`${MMGIS_URL.M20}?x=1`), 0)).toBeNull();
    expect(mmgisShape(new URL('https://mars.nasa.gov/mmgis-maps/M20/Layers/json/other.json'), 0)).toBeNull();
    expect(mmgisShape(new URL(MMGIS_URL.MSL), 0)).toBeTruthy();
  });

  it('the MAST target names and the window equal the app\'s', () => {
    expect([...MAST_TARGETS].sort()).toEqual([...mastTargets].sort());
    expect(MAST_WINDOW_YEARS).toBe(WINDOW_YEARS);
  });

  it('MAST: the app\'s request for one of its targets; another service, size, target or start date is refused', () => {
    const now = MOMENTS[1];
    const since = now - WINDOW_YEARS * 365.25 * DAY;
    const ok = mastUrl('HST', 'JUPITER', since);
    expect(mastShape(new URL(ok), now)).toBe('mast HST JUPITER');
    for (const d of [-1, 1]) expect(mastShape(new URL(mastUrl('HST', 'JUPITER', since + d * DAY)), now)).toBeTruthy(); // a visitor's clock
    for (const d of [-2, 2, 400]) expect(mastShape(new URL(mastUrl('HST', 'JUPITER', since + d * DAY)), now)).toBeNull();
    for (const t of ['NGC 1300', 'MOON', 'jupiter', 'JUPITER ']) expect(mastShape(new URL(mastUrl('HST', t, since)), now)).toBeNull();
    const mod = (f: (r: any) => void) => {
      const u = new URL(ok);
      const r = JSON.parse(u.searchParams.get('request')!);
      f(r);
      u.searchParams.set('request', JSON.stringify(r));
      return new URL(u.href);
    };
    for (const bad of [
      mod((r) => (r.service = 'Mast.Name.Lookup')), mod((r) => (r.pagesize = 100000)), mod((r) => (r.params.columns = '*')), mod((r) => (r.params.filters[2].values = ['x'.repeat(200)])),
      mod((r) => (r.params.filters[2].values = ['a;b'])), mod((r) => (r.params.filters[0].values = ['TESS'])), mod((r) => r.params.filters.push({ paramName: 'x', values: [1] })),
      mod((r) => (r.extra = 1)), mod((r) => (r.params.filters[2].values = ['a', 'b'])),
      new URL('https://mast.stsci.edu/api/v0/invoke?request=notjson'), new URL('https://mast.stsci.edu/api/v0/invoke'),
    ]) expect(mastShape(bad, now), bad.href.slice(0, 80)).toBeNull();
    expect(matchAllowed(ok, 'POST')).toBeNull();
  });
});

describe('canonical keys', () => {
  it('the day of the request is not part of the key: yesterday\'s table answers today\'s request', () => {
    expect(horizonsShape(new URL(horizonsUrl('-61', MOMENTS[1] + DAY)), MOMENTS[1] + DAY)).toBe(horizonsShape(new URL(horizonsUrl('-61', MOMENTS[1])), MOMENTS[1]));
  });

  it('equal requests in another parameter order share one key', () => {
    SERVER_NOW = MOMENTS[1];
    const a = new URL(horizonsUrl('-61', MOMENTS[1]));
    const reordered = new URL(a.origin + a.pathname + '?' + [...a.searchParams].reverse().map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&'));
    expect(horizonsShape(reordered, MOMENTS[1])).toBe(horizonsShape(a, MOMENTS[1]));
  });
});
