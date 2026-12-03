/**
 * Surface maps of the bodies other than the Earth and the Moon: which registry bodies have one, when the scene asks for it and how a
 * longitude lands on the map. The map itself is streamed by the data engine on first use and kept in the browser's store
 * (engine/textures.ts holds the source, size and licence of each, keyed by the same registry id; the Api's `bodyTexture` serves the
 * bytes). A body without a map, or whose map cannot be had (offline, a failed request), keeps its tinted / banded procedural look
 * (lib/body-style.ts) and asks again later (`mapRetryDelayMs`).
 *
 * Every map here is simple cylindrical (equirectangular), north up, covering 360 deg of longitude and 180 deg of latitude, with the
 * IAU prime meridian (the registry rotation's x axis, packages/core/src/bodies.ts) at the centre column and east to the right,
 * i.e. the layout `createMapSphere` expects (scene/celestial.ts): u = 0.5 + eastLongitude / 360. The USGS maps get that by
 * requesting the WMS box -180..180 in the IAU 2015 east-positive planetocentric system the server's layers are declared in;
 * the Jupiter map is a plain image whose own axis (checked 2026-11) reads longitude 0 at the centre and increasing to the LEFT
 * (west-positive, System III style), so east is to the right as well. The gas giant has no surface: its cloud pattern is a 2000 snapshot
 * and the centre meridian is nominal (the IAU System III prime meridian), so the Great Red Spot sits where that map puts it,
 * not where it is today.
 */

import { bodyEntityId, bodyOf, type EntityRecord } from '@eio/core';
import { meshWanted } from './body-shape';

/** How the map's columns relate to longitude. Only the first is used today; the others are for a source in another layout. */
export type MapLayout =
  /** -180..180 east, prime meridian at the centre column, east to the right (also a west-positive axis drawn with east to the right) */
  | 'centred-east'
  /** 0..360 east from the left edge */
  | 'zero-left-east'
  /** mirrored: west-positive increasing to the right, prime meridian at the centre (a view from inside; needs a flip) */
  | 'centred-west';

export interface BodyTexture {
  layout: MapLayout;
  /** asked for at once when the body is built (Mars, as before) instead of when its disc is `MAP_LOAD_PX` px wide */
  eager?: boolean;
  /** one line for the README credits and docs */
  credit: string;
}

/** Disc radius, px, at which a body's map is loaded (kept until under 40 % of it, like the mesh tier: `meshWanted`); the selected body loads it at any size (`mapWanted`). 2048 px maps are about 11 MB with mipmaps. */
export const MAP_LOAD_PX = 24;

/**
 * Should a high-res tier (a body's map, or its glb mesh with a `loadPx` of its own) be held this frame? The selected body
 * always wants it, whatever the zoom, and keeps it while it stays selected; any other body follows the size rule with
 * hysteresis (`meshWanted`: loaded at `loadPx`, kept until under 40 % of it). `shown` false (hidden) wants nothing.
 */
export function mapWanted(discPx: number, selected: boolean, wasLoaded: boolean, loadPx: number = MAP_LOAD_PX, shown = true): boolean {
  if (!shown) return false;
  return selected || meshWanted(discPx, loadPx, wasLoaded);
}

/**
 * How long the scene waits before it asks again for a map that could not be had: 2 min after the first failure, doubling up to 30 min
 * (`failures` counts the failures so far, at least 1). The engine has its own limiter and a 10 min guard per body; this only stops the
 * scene from asking every frame.
 */
export function mapRetryDelayMs(failures: number): number {
  return Math.min(30 * 60_000, 2 * 60_000 * 2 ** Math.max(0, failures - 1));
}

const USGS = 'USGS Astrogeology planetary WMS';

/** Registry id to map. The sources, licences and layers are in engine/textures.ts and docs/models.md. */
export const BODY_TEXTURES: Readonly<Record<string, BodyTexture>> = {
  MARS: { layout: 'centred-east', eager: true, credit: `${USGS} (Viking MDIM 2.1)` },
  MERCURY: { layout: 'centred-east', credit: `${USGS} (MESSENGER MDIS global mosaic)` },
  VENUS: { layout: 'centred-east', credit: `${USGS} (Magellan colourised global mosaic)` },
  JUPITER: { layout: 'centred-east', credit: 'NASA/JPL/Space Science Institute (Cassini cylindrical map PIA07782)' },
  IO: { layout: 'centred-east', credit: `${USGS} (Galileo/Voyager)` },
  EUROPA: { layout: 'centred-east', credit: `${USGS} (Galileo/Voyager)` },
  GANYMEDE: { layout: 'centred-east', credit: `${USGS} (Galileo/Voyager)` },
  CALLISTO: { layout: 'centred-east', credit: `${USGS} (Galileo/Voyager)` },
  MIMAS: { layout: 'centred-east', credit: `${USGS} (Cassini)` },
  ENCELADUS: { layout: 'centred-east', credit: `${USGS} (Cassini)` },
  TETHYS: { layout: 'centred-east', credit: `${USGS} (Cassini)` },
  DIONE: { layout: 'centred-east', credit: `${USGS} (Cassini/Voyager)` },
  RHEA: { layout: 'centred-east', credit: `${USGS} (Cassini/Voyager)` },
  TITAN: { layout: 'centred-east', credit: `${USGS} (Cassini ISS)` },
  IAPETUS: { layout: 'centred-east', credit: `${USGS} (Cassini/Voyager)` },
  TRITON: { layout: 'centred-east', credit: `${USGS} (Voyager 2)` },
  CERES: { layout: 'centred-east', credit: `${USGS} (Dawn Framing Camera global mosaic)` },
  PLUTO: { layout: 'centred-east', credit: `${USGS} (New Horizons)` },
  CHARON: { layout: 'centred-east', credit: `${USGS} (New Horizons)` },
};

/** Texture column u (0..1, left to right) of an east longitude in degrees, for a map in `layout`. */
export function textureU(eastLonDeg: number, layout: MapLayout = 'centred-east'): number {
  const wrap = (x: number) => x - Math.floor(x);
  switch (layout) {
    case 'centred-east': return wrap(0.5 + eastLonDeg / 360);
    case 'zero-left-east': return wrap(eastLonDeg / 360);
    case 'centred-west': return wrap(0.5 - eastLonDeg / 360);
  }
}

/**
 * The body entity whose high-res tier a selection wants: the selected body itself, or the body a selected object sits on or
 * orbits (`rec.bodyId`: Perseverance on Mars, an Apollo lander on the Moon, Huygens on Titan), so "render on select" holds for
 * things on a body too. Null for no selection or an unknown id. Feeds `mapWanted`'s `selected`.
 */
export function selectedBodyEntityId(rec: Pick<EntityRecord, 'provider' | 'bodyId'> | null | undefined): string | null {
  if (!rec) return null;
  const own = bodyOf(rec);
  const id = own ?? rec.bodyId;
  return id ? bodyEntityId(id) : null;
}

/** The map of a registry body, or undefined (it keeps the procedural look). */
export function textureOf(bodyId: string, table: Readonly<Record<string, BodyTexture>> = BODY_TEXTURES): BodyTexture | undefined {
  return table[bodyId];
}

/** The distinct credits, in table order, for the README / About text. */
export function textureCredits(): string[] {
  return [...new Set(Object.values(BODY_TEXTURES).map((t) => t.credit))];
}
