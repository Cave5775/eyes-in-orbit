/**
 * Close-up Earth detail: pure planning for the streamed imagery layer (scene/earth-detail.ts draws it, engine/tiles.ts keeps
 * the tiles). The base map is one 8192 px texture (4.9 km per texel); once the camera magnifies it (from about 5,000 km on a
 * typical canvas, see `detailLevel`) a window of finer tiles is laid over it. Tiles are squares of 180 / 2^z degrees (2^(z+1) across,
 * 2^z down, row 0 at the north pole), 512 px each, at levels 4 to 6 (2.4 to 0.6 km per pixel).
 */

export const TILE_PX = 512;
/** the atlas is ATLAS x ATLAS tiles, laid over the base map; a view may need at most FOOTPRINT_TILES of them */
export const ATLAS = 4;
export const FOOTPRINT_TILES = 3;
/** the finest level a tile may be asked at is 6 (0.61 km per pixel); the coarsest is the first one finer than the base map (`minDetailZ`) */
export const DETAIL_MAX_Z = 6;
/** the full base map: 8192 texels around the equator (40,075 km), what the Earth map is unless the preview or a GPU limit says otherwise */
export const BASE_KM_PER_TEXEL = 40075.017 / 8192;

const KM_PER_DEG = 111.195;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export interface DetailView {
  /** the surface point the camera looks at, geodetic degrees */
  latDeg: number;
  lonDeg: number;
  /** distance from the camera to that point, km */
  groundDistKm: number;
  fovDeg: number;
  /** height of the drawing buffer, pixels */
  viewportPx: number;
  aspect: number;
  /** size of a texel of the base map as drawn at the equator, km (`SceneController.earthBaseMap`); the full 8192 px map when absent */
  baseKmPerTexel?: number;
}

export interface DetailWindow {
  z: number;
  /** column and row of the top-left tile of the ATLAS x ATLAS window */
  tx: number;
  ty: number;
}

/**
 * A tile's address at NASA GIBS: "Blue Marble: shaded relief and bathymetry" (500 m per pixel at best) through the WMS of
 * the plain equirectangular grid (EPSG:4326, `best`). Level z has tiles 180 / 2^z degrees square (2^(z+1) across, 2^z down,
 * row 0 at the north pole), 512 px JPEG. GIBS sends `Access-Control-Allow-Origin: *`, so the browser loads it directly.
 */
export const GIBS_WMS = 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi';
export const GIBS_LAYER = 'BlueMarble_ShadedRelief_Bathymetry';
export const GIBS_MIN_Z = 3;
/** the finest level worth asking for (0.61 km per pixel; deeper would only be upscaled) */
export const GIBS_MAX_Z = 6;

/** [west, south, east, north] in degrees. */
export function gibsBbox({ z, x, y }: { z: number; x: number; y: number }): [number, number, number, number] {
  const s = 180 / 2 ** z;
  return [-180 + x * s, 90 - (y + 1) * s, -180 + (x + 1) * s, 90 - y * s];
}

/** Is it a tile of the grid at a level GIBS is asked for? */
export const isGibsTile = (z: number, x: number, y: number): boolean =>
  [z, x, y].every(Number.isInteger) && z >= GIBS_MIN_Z && z <= GIBS_MAX_Z && x >= 0 && x < 2 ** (z + 1) && y >= 0 && y < 2 ** z;

export function gibsTileUrl(id: { z: number; x: number; y: number }): string {
  const q = new URLSearchParams({
    SERVICE: 'WMS', REQUEST: 'GetMap', VERSION: '1.1.1', LAYERS: GIBS_LAYER, STYLES: '', FORMAT: 'image/jpeg',
    SRS: 'EPSG:4326', WIDTH: String(TILE_PX), HEIGHT: String(TILE_PX), BBOX: gibsBbox(id).join(','),
  });
  return `${GIBS_WMS}?${q.toString()}`;
}

export const tileDeg = (z: number): number => 180 / 2 ** z;

/** The larger side, in degrees, of the ground the view shows (with a 25 % margin), at the looked-at latitude. */
export function viewSpanDeg(v: Pick<DetailView, 'latDeg' | 'groundDistKm' | 'fovDeg' | 'aspect'>): number {
  const halfKm = v.groundDistKm * Math.tan((v.fovDeg * Math.PI) / 360) * Math.max(1, v.aspect) * 1.25;
  const halfLatDeg = halfKm / KM_PER_DEG;
  const halfLonDeg = halfKm / (KM_PER_DEG * Math.max(0.2, Math.cos((v.latDeg * Math.PI) / 180)));
  return 2 * Math.max(halfLatDeg, halfLonDeg);
}

/** The hand-over from the detail window to the base map, as a share of the window's width (the shader's `uDetailFeather`). */
export const FEATHER_NARROW = 0.04;
export const FEATHER_WIDE = 0.3;

/**
 * How soft the window's edge is. While the window covers the view with room to spare (the view spans at most FOOTPRINT_TILES of its
 * ATLAS tiles) the edge is off screen or nearly so and a narrow blend is enough. Farther out, where the window is only the middle of
 * the view, its rectangle is on screen: the blend then widens with how much of the view the window misses, up to the outer 30 % of
 * the window on each side, so no rectangle shows against the base map.
 */
export function detailFeather(z: number, v: Pick<DetailView, 'latDeg' | 'groundDistKm' | 'fovDeg' | 'aspect'>): number {
  const need = viewSpanDeg(v) / (ATLAS * tileDeg(z)); // 1: the view is as wide as the window
  const covered = FOOTPRINT_TILES / ATLAS; // up to this share the window holds the whole view
  if (need <= covered) return FEATHER_NARROW;
  return Math.min(FEATHER_WIDE, FEATHER_NARROW + (need - covered) * (FEATHER_WIDE - FEATHER_NARROW) / (1 - covered));
}

/** Ground size of one screen pixel at the looked-at point, km. */
export function kmPerScreenPx(v: Pick<DetailView, 'groundDistKm' | 'fovDeg' | 'viewportPx'>): number {
  return (2 * v.groundDistKm * Math.tan((v.fovDeg * Math.PI) / 360)) / Math.max(1, v.viewportPx);
}

/**
 * Tile level for a view: as fine as one tile pixel per screen pixel (capped at DETAIL_MAX_Z), but, while the view fits, coarse
 * enough that its footprint spans at most FOOTPRINT_TILES tiles each way (the rest of the ATLAS leaves room to pan before the
 * window moves). Null when the base map is already as sharp as the screen needs.
 *
 * Where the layer starts (the crossover): detail only helps once a screen pixel is smaller than a texel of the base map as drawn
 * (`baseKmPerTexel`). The full map has 4.9 km per texel (level 3's resolution), so `kmPerScreenPx` < 4.9, i.e. a ground distance of
 * 5.9 x the canvas height in px (about 5,000 km at 850 px, 3,500 km at 600 px, 6,400 km at 1080 px). While the 2048 px first-run
 * preview is shown (19.6 km per texel), or when the GPU shrank the map, the crossover is that many times farther out and level 3
 * tiles (4.9 km) already beat the base. Farther out than the footprint fits the atlas at the coarsest level (45 degrees at
 * level 4); the level then stays there and the window covers the middle of the view only: the soft edge of the blend
 * (`uDetailBox`) hands over to the base map, which is nearly as sharp there (one tile pixel is at most 2 base texels), so no seam
 * shows. Closer in, the footprint rule picks the level, so the whole view is covered.
 */
export function detailLevel(v: DetailView): number | null {
  const km = kmPerScreenPx(v);
  const zRes = Math.ceil(Math.log2((KM_PER_DEG * 180) / (TILE_PX * Math.max(km, 1e-6))));
  const spanDeg = viewSpanDeg(v);
  const zFit = Math.floor(Math.log2(180 / (spanDeg / FOOTPRINT_TILES)));
  const base = v.baseKmPerTexel ?? BASE_KM_PER_TEXEL;
  if (km >= base) return null; // the base map is at least as sharp as the screen
  const minZ = minDetailZ(base);
  const wanted = Math.min(Math.max(zRes, minZ), DETAIL_MAX_Z);
  return Math.max(minZ, Math.min(wanted, zFit));
}

/** The coarsest tile level whose pixels are finer than a texel of the base map (level 3 = 4.9 km: 3 for the preview, 4 for the full map). */
export function minDetailZ(baseKmPerTexel: number): number {
  for (let z = GIBS_MIN_Z; z < DETAIL_MAX_Z; z++) if ((KM_PER_DEG * 180) / (TILE_PX * 2 ** z) < baseKmPerTexel * 0.99) return z;
  return DETAIL_MAX_Z;
}

/** Tile window of level z centred as well as the grid allows on the looked-at point. */
export function windowFor(z: number, latDeg: number, lonDeg: number): DetailWindow {
  const s = tileDeg(z);
  const fx = (lonDeg + 180) / s, fy = (90 - latDeg) / s;
  return {
    z,
    tx: clamp(Math.round(fx - ATLAS / 2), 0, 2 ** (z + 1) - ATLAS),
    ty: clamp(Math.round(fy - ATLAS / 2), 0, 2 ** z - ATLAS),
  };
}

/**
 * Keep the current window while the looked-at point stays within half a tile of its centre (that leaves at least
 * FOOTPRINT_TILES / 2 tiles on every side, which is what the level choice assumes) and the level is unchanged, so a small
 * pan does not rebuild the atlas; otherwise a freshly centred one. The grid does not wrap: a window is clamped at the poles and at
 * the date line (longitude +-180), so a view across the date line sees detail on one side only (the base map shows on the other).
 */
export function nextWindow(current: DetailWindow | null, z: number, latDeg: number, lonDeg: number): DetailWindow {
  if (current && current.z === z) {
    const s = tileDeg(z);
    const fx = (lonDeg + 180) / s - current.tx, fy = (90 - latDeg) / s - current.ty;
    if (Math.abs(fx - ATLAS / 2) <= 0.5 && Math.abs(fy - ATLAS / 2) <= 0.5) return current;
  }
  const w = windowFor(z, latDeg, lonDeg);
  // the same window again (the grid edge clamps it near the poles and the date line): the same object, so nothing is redrawn
  return current && current.z === w.z && current.tx === w.tx && current.ty === w.ty ? current : w;
}

/** The window's rectangle in the base map's texture coordinates: [u0, v0, u1, v1] with v = 0 at the south pole. */
export function windowBox(w: DetailWindow): [number, number, number, number] {
  const s = tileDeg(w.z);
  const u0 = (w.tx * s) / 360, u1 = ((w.tx + ATLAS) * s) / 360;
  const v1 = 1 - (w.ty * s) / 180, v0 = 1 - ((w.ty + ATLAS) * s) / 180;
  return [u0, v0, u1, v1];
}

/** The tiles of the window in atlas order (row-major), with their atlas offsets in pixels. */
export function windowTiles(w: DetailWindow): { z: number; x: number; y: number; px: number; py: number }[] {
  const out: { z: number; x: number; y: number; px: number; py: number }[] = [];
  for (let j = 0; j < ATLAS; j++) {
    for (let i = 0; i < ATLAS; i++) out.push({ z: w.z, x: w.tx + i, y: w.ty + j, px: i * TILE_PX, py: j * TILE_PX });
  }
  return out;
}

/** Latitude (geodetic, degrees) to the texture's v coordinate; the inverse of what the Earth shader computes. */
export const vOfLat = (latDeg: number): number => latDeg / 180 + 0.5;
export const uOfLon = (lonDeg: number): number => lonDeg / 360 + 0.5;
