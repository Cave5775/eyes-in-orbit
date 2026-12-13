import type { Credentials } from '../credentials';
import type { WithLock } from '../net/lock';
import type { Connector } from '../scheduler';
import { bodies } from './bodies';
import { celestrak } from './celestrak';
import { dsn } from './dsn';
import { flightclub } from './flightclub';
import { horizons } from './horizons';
import { horizonsBodies } from './horizons-bodies';
import { issLive } from './iss-live';
import { issRest } from './iss-rest';
import { createLaunchlibrary } from './launchlibrary';
import { createMinorPlanets } from './minor-planets';
import { observatories } from './observatories';
import { snapi } from './snapi';
import { createSpacetrack } from './spacetrack';
import { surfaceSites } from './surface-sites';
import { notam, satnogs, webcastOcr } from './stubs';

/** Every connector the engine runs, in start order. `follow.ts` has a row for each of them. */
export function defaultConnectors(deps: { credentials: Credentials; withLock: WithLock; fetch?: typeof fetch; minOrbits?: number }): Connector[] {
  const { credentials, withLock } = deps;
  return [
    bodies, flightclub, celestrak, createLaunchlibrary(credentials), snapi, surfaceSites, dsn, horizons, horizonsBodies, observatories,
    createMinorPlanets({ withLock, fetch: deps.fetch, minOrbits: deps.minOrbits }), issRest, issLive, createSpacetrack({ credentials, fetch: deps.fetch }), satnogs, notam, webcastOcr,
  ];
}
