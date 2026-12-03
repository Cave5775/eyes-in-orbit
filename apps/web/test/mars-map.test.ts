import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { MARS, MOON, bodyEntityRecords, bodyStateEci, convert, iauAngles, inertialToFixedMatrix, mulMV, precessDir, type Vec3 } from '@eio/core';
import { bodyFixedToInertial, fitMapSize, poleDirection } from '../src/lib/body-map';
import { CelestialLayer, EAGER_RETRIES, createMapSphere, type MapEnv } from '../src/scene/celestial';
import { mapRetryDelayMs } from '../src/lib/body-textures';

const T0 = Date.UTC(2026, 9, 25, 12, 0, 0);
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

describe('fitMapSize', () => {
  it('keeps a map the GPU can hold and scales a wider one down to the limit, keeping the aspect ratio', () => {
    expect(fitMapSize(4096, 2048, 8192)).toEqual({ width: 4096, height: 2048, scaled: false });
    expect(fitMapSize(4096, 2048, 4096)).toEqual({ width: 4096, height: 2048, scaled: false });
    expect(fitMapSize(8192, 4096, 4096)).toEqual({ width: 4096, height: 2048, scaled: true });
    expect(fitMapSize(4096, 2048, 2000)).toEqual({ width: 2000, height: 1000, scaled: true });
  });
});

describe('body orientation of a mapped sphere', () => {
  it('the geometry z axis (the texture poles) maps to the IAU pole direction in the inertial frame', () => {
    for (const body of [MARS, MOON]) {
      for (const t of [T0, T0 + 3.7 * 3_600_000, Date.UTC(2030, 0, 1), Date.UTC(2000, 0, 1, 12)]) {
        const pole = poleDirection(body, t); // precessed to the date for Mars (J2000 pole in the scene's of-date axes)
        const z = mulMV(bodyFixedToInertial(body, t), [0, 0, 1]);
        for (let i = 0; i < 3; i++) expect(z[i]).toBeCloseTo(pole[i], 12);
      }
    }
    // Mars' pole is at RA 317.68, Dec 52.89: in the +x, -y, +z octant, 37.1 degrees from the Earth's pole
    const p = poleDirection(MARS);
    expect(p[0]).toBeGreaterThan(0);
    expect(p[1]).toBeLessThan(0);
    expect(Math.acos(p[2]) * (180 / Math.PI)).toBeCloseTo(90 - 52.8865, 6);
  });

  it('the prime meridian (+x) lies in the equator and advances east with the rotation', () => {
    const dt = 60_000;
    const a = mulMV(bodyFixedToInertial(MARS, T0), [1, 0, 0]);
    const b = mulMV(bodyFixedToInertial(MARS, T0 + dt), [1, 0, 0]);
    const pole = poleDirection(MARS, T0);
    expect(dot(a, pole)).toBeCloseTo(0, 12);
    // counterclockwise about the north pole = prograde rotation
    expect(dot(cross(a, b), pole)).toBeGreaterThan(0);
    // 350.892 deg/day
    const ang = Math.acos(Math.min(1, dot(a, b))) * (180 / Math.PI);
    expect(ang).toBeCloseTo((350.89198226 / 1440) % 360, 4);
  });

  it('is the inverse of the inertial-to-fixed matrix (a body-fixed surface point round-trips)', () => {
    const lon = (-133.8 * Math.PI) / 180, lat = (18.65 * Math.PI) / 180; // Olympus Mons
    const fixed: Vec3 = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
    const inertial = mulMV(bodyFixedToInertial(MARS, T0), fixed);
    const back = mulMV(inertialToFixedMatrix(MARS, T0), precessDir(inertial, T0, true)); // scene axes are of date, the IAU matrix is J2000
    for (let i = 0; i < 3; i++) expect(back[i]).toBeCloseTo(fixed[i], 12);
  });

  it('a point on the Mars surface through convert lands on the drawn mesh (within metres), and the Mars pole of the mesh is the precessed IAU pole', () => {
    const lon = (-133.8 * Math.PI) / 180, lat = (18.65 * Math.PI) / 180;
    const fixed: Vec3 = [MARS.radiusKm * Math.cos(lat) * Math.cos(lon), MARS.radiusKm * Math.cos(lat) * Math.sin(lon), MARS.radiusKm * Math.sin(lat)];
    for (const t of [T0, Date.UTC(2031, 5, 1)]) {
      const viaConvert = convert({ frame: 'MARS:fixed', r: fixed }, 'EARTH:inertial', t).r;
      const centre = bodyStateEci('MARS', t).r;
      const mesh = mulMV(bodyFixedToInertial(MARS, t), fixed);
      for (let i = 0; i < 3; i++) expect(Math.abs(viaConvert[i] - centre[i] - mesh[i])).toBeLessThan(1e-3); // 1 m
    }
  });
});

describe('the Moon mesh is in the axes of date', () => {
  it('its pole and prime meridian are the J2000 IAU ones precessed to the date, as for a J2000-group body (the hop rotates its position the same way)', () => {
    // the J2000 IAU pole of the date T0: constant, drift and the E1..E13 terms (core iauAngles)
    const a = iauAngles(MOON.rotation as never, T0), ra = a.raDeg * Math.PI / 180, dec = a.decDeg * Math.PI / 180;
    const want: Vec3 = [Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)];
    const got = poleDirection(MOON, T0), pre = precessDir(want, T0, false);
    for (let i = 0; i < 3; i++) expect(got[i]).toBeCloseTo(pre[i], 12);
    // a body with the Moon's IAU rotation but a J2000 frame (the precession applied by body-map) gives the same matrix as the Moon
    const moon = bodyFixedToInertial(MOON, T0), asJ2000Body = bodyFixedToInertial({ ...MOON, id: 'X' }, T0);
    for (let i = 0; i < 9; i++) expect(moon[i]).toBeCloseTo(asJ2000Body[i], 12);
  });
});

describe('createMapSphere (the layout of the map on the sphere)', () => {
  const g = createMapSphere(100, 64, 32);
  const pos = g.getAttribute('position'), uv = g.getAttribute('uv');
  const at = (u: number, v: number): Vec3 => {
    let best = 0, bd = Infinity;
    for (let i = 0; i < uv.count; i++) {
      const d = (uv.getX(i) - u) ** 2 + (uv.getY(i) - v) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return [pos.getX(best), pos.getY(best), pos.getZ(best)];
  };

  it('has the map centre (u = 0.5, equator) on +x and the poles on +-z', () => {
    const c = at(0.5, 0.5);
    expect(c[0]).toBeCloseTo(100, 6);
    expect(Math.abs(c[1])).toBeLessThan(1e-6);
    expect(Math.abs(c[2])).toBeLessThan(1e-6);
    expect(at(0.5, 1)[2]).toBeCloseTo(100, 6);
    expect(at(0.5, 0)[2]).toBeCloseTo(-100, 6);
  });

  it('puts east (u growing, longitude growing) towards +y: the map is not mirrored', () => {
    // 90 degrees east of the prime meridian is u = 0.75, 90 degrees west u = 0.25
    const east = at(0.75, 0.5), west = at(0.25, 0.5);
    expect(east[1]).toBeCloseTo(100, 6);
    expect(west[1]).toBeCloseTo(-100, 6);
    // the date line is at u = 0 / 1
    expect(at(0, 0.5)[0]).toBeCloseTo(-100, 6);
  });
});

/** The layer holding only Mars, with a texture loader the test controls. */
function marsLayer(loadTexture: MapEnv['loadTexture'], env: Partial<MapEnv> = {}) {
  const scene = new THREE.Scene();
  const layer = new CelestialLayer(scene, new THREE.Vector3(1, 0, 0), { loadTexture, ...env });
  layer.setBodies(bodyEntityRecords().filter((r) => r.id === 'body-mars'));
  const mesh = scene.children.find((o) => o instanceof THREE.Mesh) as THREE.Mesh;
  return { scene, layer, mesh };
}

describe('Mars in the celestial layer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is a sphere of the equatorial radius whose pole axis follows the IAU pole as it is placed', () => {
    const { layer, mesh } = marsLayer(() => undefined);
    expect((mesh.geometry as THREE.SphereGeometry).parameters.radius).toBe(MARS.radiusKm);
    for (const t of [T0, T0 + 86_400_000 * 100]) {
      layer.update(t, new THREE.Vector3());
      const z = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion);
      const pole = poleDirection(MARS, t);
      expect(z.x).toBeCloseTo(pole[0], 6);
      expect(z.y).toBeCloseTo(pole[1], 6);
      expect(z.z).toBeCloseTo(pole[2], 6);
      // and the prime meridian direction is the matrix's x column
      const x = new THREE.Vector3(1, 0, 0).applyQuaternion(mesh.quaternion);
      const m = mulMV(bodyFixedToInertial(MARS, t), [1, 0, 0]);
      expect(x.x).toBeCloseTo(m[0], 6);
      expect(x.y).toBeCloseTo(m[1], 6);
      expect(x.z).toBeCloseTo(m[2], 6);
    }
  });

  it('keeps the tinted fallback and says how to get the map when the texture is missing', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { mesh } = marsLayer((_url, _ok, fail) => fail());
    const mat = mesh.material as THREE.ShaderMaterial;
    expect(mat.uniforms.uTint).toBeDefined();
    expect(mat.uniforms.uTex).toBeUndefined();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('map not available'));
  });

  it('asks the engine for the MARS map, and a loaded map replaces the tinted material', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const urls: string[] = [];
    const tex = new THREE.Texture({ width: 4096, height: 2048 } as unknown as HTMLImageElement);
    const { mesh } = marsLayer((url, ok) => { urls.push(url); ok(tex); });
    expect(urls).toEqual(['MARS']);
    const mat = mesh.material as THREE.ShaderMaterial;
    expect(mat.uniforms.uTex.value).toBe(tex);
    expect(mat.uniforms.uHasTex.value).toBe(1);
    expect(tex.colorSpace).toBe(THREE.NoColorSpace);
  });

  it('asks again after a failed load: 2 min, then 4, doubling, a bounded number of times, and never after the layer is disposed', () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      let asked = 0;
      const { layer } = marsLayer((_id, _ok, fail) => { asked++; fail(); });
      expect(asked).toBe(1);
      vi.advanceTimersByTime(mapRetryDelayMs(1) - 1);
      expect(asked).toBe(1);
      vi.advanceTimersByTime(1);
      expect(asked).toBe(2);
      vi.advanceTimersByTime(mapRetryDelayMs(2) - 1);
      expect(asked).toBe(2);
      vi.advanceTimersByTime(1);
      expect(asked).toBe(3);
      vi.advanceTimersByTime(24 * 3_600_000); // the rest of the tries, then silence
      expect(asked).toBe(1 + EAGER_RETRIES);
      vi.advanceTimersByTime(24 * 3_600_000);
      expect(asked).toBe(1 + EAGER_RETRIES);
      void layer;
    } finally {
      vi.useRealTimers();
    }
  });

  it('a retry that succeeds applies the map; a layer disposed while waiting asks no more', () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const tex = new THREE.Texture({ width: 4096, height: 2048 } as unknown as HTMLImageElement);
      let asked = 0;
      const first = marsLayer((_id, ok, fail) => { asked++; asked === 1 ? fail() : ok(tex); });
      vi.advanceTimersByTime(mapRetryDelayMs(1));
      expect(asked).toBe(2);
      expect((first.mesh.material as THREE.ShaderMaterial).uniforms.uTex.value).toBe(tex);
      let asked2 = 0;
      const second = marsLayer((_id, _ok, fail) => { asked2++; fail(); });
      second.layer.dispose();
      vi.advanceTimersByTime(24 * 3_600_000);
      expect(asked2).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a map that arrives after Mars left the layer', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    let finish: (t: THREE.Texture) => void = () => undefined;
    const { layer, mesh } = marsLayer((_u, ok) => { finish = ok; });
    layer.setBodies([]);
    const tex = new THREE.Texture({ width: 2048, height: 1024 } as unknown as HTMLImageElement);
    const dispose = vi.spyOn(tex, 'dispose');
    finish(tex);
    expect(dispose).toHaveBeenCalled();
    expect((mesh.material as THREE.ShaderMaterial).uniforms.uTex).toBeUndefined();
  });
});
