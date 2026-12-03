import { describe, expect, it } from 'vitest';
import {
  ATLAS, BASE_KM_PER_TEXEL, DETAIL_MAX_Z, FEATHER_NARROW, minDetailZ, FEATHER_WIDE, detailFeather, viewSpanDeg, gibsBbox, gibsTileUrl, isGibsTile, TILE_PX, detailLevel, kmPerScreenPx, nextWindow, tileDeg, uOfLon, vOfLat, windowBox, windowFor, windowTiles,
  type DetailView,
} from '../src/lib/earth-detail';

const view = (groundDistKm: number, over: Partial<DetailView> = {}): DetailView => ({
  latDeg: 28.5, lonDeg: -80.6, groundDistKm, fovDeg: 45, viewportPx: 800, aspect: 1.2, ...over,
});

describe('detail level', () => {
  it('turns off when the base map is already as sharp as the screen needs', () => {
    expect(detailLevel(view(24000))).toBeNull();
    expect(detailLevel(view(8000))).toBeNull();
    expect(detailLevel(view(5000))).toBeNull();
  });

  it('starts where a screen pixel is smaller than a base texel (4.9 km) and gets finer as the camera comes down, up to level 6', () => {
    expect(detailLevel(view(4500))).toBe(4); // an 800 px canvas: 4.7 km per pixel; the window covers the middle of the view only
    expect(detailLevel(view(3500))).toBe(4);
    expect(detailLevel(view(2500))).toBe(4);
    expect(detailLevel(view(1200))).toBe(5);
    expect(detailLevel(view(600))).toBe(6);
    expect(detailLevel(view(150))).toBe(DETAIL_MAX_Z);
    expect(detailLevel(view(5))).toBe(DETAIL_MAX_Z);
  });

  it('engages at about 5.9 x the canvas height in km, so about 5,000 km on a typical canvas', () => {
    const farthest = (viewportPx: number) => {
      let d = 100;
      while (detailLevel(view(d + 10, { viewportPx })) !== null) d += 10;
      return d;
    };
    expect(farthest(850)).toBeGreaterThan(4800);
    expect(farthest(850)).toBeLessThan(5200);
    expect(farthest(600)).toBeLessThan(farthest(850)); // a small canvas needs no help until closer
    expect(farthest(1080)).toBeGreaterThan(farthest(850));
    for (const px of [300, 600, 850, 1080, 2160]) expect(kmPerScreenPx({ groundDistKm: farthest(px), fovDeg: 45, viewportPx: px })).toBeLessThan(4.9); // never while the base map is sharper than the screen
  });

  it('never picks a level whose footprint is wider than three tiles, except level 4 far out (the window then covers the middle of the view)', () => {
    for (const d of [1500, 2500, 3500, 6000]) {
      const z = detailLevel(view(d));
      if (z === null || z === 4) continue;
      const halfKm = d * Math.tan((45 * Math.PI) / 360) * 1.2 * 1.25;
      const spanDeg = 2 * (halfKm / (111.195 * Math.cos((28.5 * Math.PI) / 180)));
      expect(spanDeg / tileDeg(z)).toBeLessThanOrEqual(3.01);
    }
  });

  it('is coarser near the poles, where a degree of longitude is short, and for a larger window', () => {
    const lv = (v: DetailView) => detailLevel(v) ?? 0; // 0: no detail layer
    expect(lv(view(1500, { latDeg: 80 }))).toBeLessThanOrEqual(lv(view(1500, { latDeg: 0 })));
    expect(lv(view(1500, { aspect: 2.4 }))).toBeLessThanOrEqual(lv(view(1500, { aspect: 1 })));
    expect(lv(view(1000, { latDeg: 80 }))).toBeLessThan(lv(view(1000, { latDeg: 0 })));
  });

  it('measures a screen pixel on the ground', () => {
    expect(kmPerScreenPx({ groundDistKm: 1000, fovDeg: 45, viewportPx: 800 })).toBeCloseTo((2 * 1000 * Math.tan((22.5 * Math.PI) / 180)) / 800, 9);
    expect(kmPerScreenPx({ groundDistKm: 1000, fovDeg: 45, viewportPx: 0 })).toBeGreaterThan(0); // no division by zero
  });
});

describe('tile window', () => {
  it('centres the window on the looked-at point and stays inside the grid', () => {
    const w = windowFor(6, 28.5, -80.6);
    const s = tileDeg(6);
    const cx = (w.tx + ATLAS / 2) * s - 180, cy = 90 - (w.ty + ATLAS / 2) * s;
    expect(Math.abs(cx - -80.6)).toBeLessThanOrEqual(s / 2 + 1e-9);
    expect(Math.abs(cy - 28.5)).toBeLessThanOrEqual(s / 2 + 1e-9);
    // corners of the world: clamped, never negative or past the last tile
    expect(windowFor(5, 89.9, -179.9)).toEqual({ z: 5, tx: 0, ty: 0 });
    expect(windowFor(5, -89.9, 179.9)).toEqual({ z: 5, tx: 2 ** 6 - ATLAS, ty: 2 ** 5 - ATLAS });
  });

  it('keeps the window while the point stays in its middle tiles, recentres when it leaves', () => {
    const w = windowFor(5, 28.5, -80.6);
    expect(nextWindow(w, 5, 28.5, -80.6)).toBe(w);
    const s = tileDeg(5);
    const centre = { lat: 90 - (w.ty + ATLAS / 2) * s, lon: -180 + (w.tx + ATLAS / 2) * s };
    expect(nextWindow(w, 5, centre.lat + 0.4 * s, centre.lon + 0.4 * s)).toBe(w); // small pan
    expect(nextWindow(w, 5, centre.lat, centre.lon + 0.7 * s)).not.toBe(w); // more than half a tile from the centre
    const far = nextWindow(w, 5, 28.5, -80.6 + 3 * s);
    expect(far).not.toBe(w);
    expect(far.tx).toBeGreaterThan(w.tx);
    // a different level always rebuilds
    expect(nextWindow(w, 6, 28.5, -80.6).z).toBe(6);
    expect(nextWindow(null, 4, 0, 0).z).toBe(4);
  });

  it('lists ATLAS x ATLAS tiles row by row with their atlas pixel offsets', () => {
    const tiles = windowTiles({ z: 5, tx: 10, ty: 3 });
    expect(tiles).toHaveLength(ATLAS * ATLAS);
    expect(tiles[0]).toEqual({ z: 5, x: 10, y: 3, px: 0, py: 0 });
    expect(tiles[1]).toEqual({ z: 5, x: 11, y: 3, px: TILE_PX, py: 0 });
    expect(tiles[ATLAS]).toEqual({ z: 5, x: 10, y: 4, px: 0, py: TILE_PX });
    expect(tiles[tiles.length - 1]).toEqual({ z: 5, x: 13, y: 6, px: 3 * TILE_PX, py: 3 * TILE_PX });
  });

  it('maps the window to the base map\'s texture coordinates, north at the top (v = 1)', () => {
    const w = { z: 4, tx: 0, ty: 0 };
    const [u0, v0, u1, v1] = windowBox(w);
    expect([u0, v1]).toEqual([0, 1]); // north-west corner of the world
    expect(u1).toBeCloseTo((ATLAS * tileDeg(4)) / 360, 12);
    expect(v1 - v0).toBeCloseTo((ATLAS * tileDeg(4)) / 180, 12);
    // the point the window was built around lies inside its box
    const win = windowFor(6, 28.5, -80.6);
    const [a, b, c, d] = windowBox(win);
    expect(uOfLon(-80.6)).toBeGreaterThan(a);
    expect(uOfLon(-80.6)).toBeLessThan(c);
    expect(vOfLat(28.5)).toBeGreaterThan(b);
    expect(vOfLat(28.5)).toBeLessThan(d);
  });
});

describe('GIBS tile address', () => {
  it('builds the WMS request of the equirectangular grid', () => {
    expect(gibsBbox({ z: 3, x: 0, y: 0 })).toEqual([-180, 67.5, -157.5, 90]);
    expect(gibsBbox({ z: 6, x: 127, y: 63 })).toEqual([177.1875, -90, 180, -87.1875]);
    const u = new URL(gibsTileUrl({ z: 4, x: 5, y: 3 }));
    expect(u.origin + u.pathname).toBe('https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      SERVICE: 'WMS', REQUEST: 'GetMap', VERSION: '1.1.1', LAYERS: 'BlueMarble_ShadedRelief_Bathymetry', STYLES: '', FORMAT: 'image/jpeg',
      SRS: 'EPSG:4326', WIDTH: '512', HEIGHT: '512', BBOX: '-123.75,45,-112.5,56.25',
    });
  });
  it('puts a known place inside its window tile and its request box (Naples, checked against the live service: 200 image/jpeg)', () => {
    const [lat, lon] = [40.85, 14.27];
    const w = windowFor(4, lat, lon);
    const t = windowTiles(w).find((x) => {
      const [west, south, east, north] = gibsBbox(x);
      return lon >= west && lon < east && lat >= south && lat < north;
    });
    expect(t).toBeDefined();
    expect(gibsBbox(t!)).toEqual([11.25, 33.75, 22.5, 45]); // lon,lat order (WMS 1.1.1 EPSG:4326), west first
    expect(new URL(gibsTileUrl(t!)).searchParams.get('BBOX')).toBe('11.25,33.75,22.5,45');
  });
  it('knows which tiles exist', () => {
    expect(isGibsTile(3, 15, 7)).toBe(true);
    expect(isGibsTile(3, 16, 7)).toBe(false);
    expect(isGibsTile(3, 0, 8)).toBe(false);
    expect(isGibsTile(2, 0, 0)).toBe(false);
    expect(isGibsTile(7, 0, 0)).toBe(false);
    expect(isGibsTile(4, 1.5, 0)).toBe(false);
  });
});

describe('window edge softness', () => {
  const v = (d: number, over: Partial<DetailView> = {}) => view(d, over);
  const feather = (d: number, over: Partial<DetailView> = {}) => detailFeather(detailLevel(v(d, over))!, v(d, over));

  it('is narrow where the window covers the view and wide where it is only the middle of it', () => {
    expect(feather(1500)).toBe(FEATHER_NARROW); // level 4 or finer, the whole view inside the window
    expect(feather(600)).toBe(FEATHER_NARROW);
    expect(feather(4500)).toBeGreaterThan(0.2); // the window's rectangle is on screen
    expect(feather(4500)).toBeLessThanOrEqual(FEATHER_WIDE);
  });

  it('widens steadily with how much of the view the window misses, and never goes past the cap or under the narrow edge', () => {
    let last = 0;
    for (const d of [1500, 2200, 2600, 3000, 3500, 4000, 4500, 4700]) {
      const f = feather(d);
      expect(f).toBeGreaterThanOrEqual(last);
      expect(f).toBeGreaterThanOrEqual(FEATHER_NARROW);
      expect(f).toBeLessThanOrEqual(FEATHER_WIDE);
      last = f;
    }
    expect(detailFeather(4, v(60000))).toBe(FEATHER_WIDE);
  });

  it('holds the whole view inside the sharp part of the window whenever the window covers it', () => {
    for (const d of [300, 800, 1500]) {
      const z = detailLevel(v(d))!;
      expect(viewSpanDeg(v(d)) / (ATLAS * tileDeg(z))).toBeLessThanOrEqual(0.75 + 1e-9);
    }
  });
});

describe('window identity near the grid edge', () => {
  it('returns the same window object while a clamped window is unchanged (no redraw)', () => {
    const w0 = nextWindow(null, 5, 89.5, 10);
    expect(w0.ty).toBe(0); // clamped at the pole
    for (const lat of [89.6, 89.9, 89.2]) expect(nextWindow(w0, 5, lat, 10.3)).toBe(w0);
    const e = nextWindow(null, 5, 20, 179.9);
    expect(e.tx).toBe(2 ** 6 - ATLAS); // clamped at the date line
    expect(nextWindow(e, 5, 20, 179.95)).toBe(e);
  });
});

describe('crossover from the live base map', () => {
  const farthest = (over: Partial<DetailView>) => {
    let d = 100;
    while (detailLevel(view(d + 50, over)) !== null) d += 50;
    return d;
  };

  it('is the full 8192 px map unless told otherwise', () => {
    expect(BASE_KM_PER_TEXEL).toBeCloseTo(4.892, 3);
    expect(detailLevel(view(4000))).toBe(detailLevel(view(4000, { baseKmPerTexel: BASE_KM_PER_TEXEL })));
    expect(minDetailZ(BASE_KM_PER_TEXEL)).toBe(4); // level 3 is the same resolution: no gain
  });

  it('engages farther out while the 2048 px preview (19.6 km per texel) is shown, with level 3 tiles', () => {
    const preview = { baseKmPerTexel: 40075.017 / 2048 };
    expect(minDetailZ(preview.baseKmPerTexel)).toBe(3);
    expect(detailLevel(view(12000, preview))).toBe(3); // 12.4 km per screen pixel: the preview is blurrier than that
    expect(detailLevel(view(12000))).toBeNull(); // the full map is already sharper than the screen
    expect(farthest(preview)).toBeGreaterThan(3.5 * farthest({}));
    expect(farthest(preview)).toBeLessThan(4.5 * farthest({}));
  });

  it('follows a map the GPU shrank to 4096 px (9.8 km per texel)', () => {
    const small = { baseKmPerTexel: 40075.017 / 4096 };
    expect(farthest(small)).toBeGreaterThan(1.8 * farthest({}));
    expect(detailLevel(view(8000, small))).toBe(3);
  });

  it('never asks for tiles coarser than the finest the base map lacks, nor finer than level 6', () => {
    for (const base of [40075.017 / 16384, 4.89, 9.8, 19.6, 80]) {
      const m = minDetailZ(base);
      expect(m).toBeGreaterThanOrEqual(3);
      expect(m).toBeLessThanOrEqual(DETAIL_MAX_Z);
      for (const d of [20, 300, 1500, 5000, 15000]) {
        const z = detailLevel(view(d, { baseKmPerTexel: base }));
        if (z !== null) expect(z).toBeGreaterThanOrEqual(m);
        if (z !== null) expect(z).toBeLessThanOrEqual(DETAIL_MAX_Z);
      }
    }
  });
});
