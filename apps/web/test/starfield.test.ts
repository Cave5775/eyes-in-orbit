import { describe, expect, it } from 'vitest';
import { advance, makeStars, starPoint } from '../src/lib/starfield';

const at = (i: number, p: number) => starPoint(makeStars(50, 20), i, p, 500, { x: 0, y: 0 });

describe('the flight through the stars', () => {
  it('sends every flyer outward, past the edge', () => {
    for (let i = 0; i < 50; i++) {
      let r = 0;
      for (let p = 0.1; p <= 1; p += 0.1) {
        const q = at(i, p), d = Math.hypot(q.x, q.y);
        expect(d).toBeGreaterThan(r);
        r = d;
      }
      expect(r).toBeGreaterThan(400);
    }
  });

  it('curves the paths without turning the field', () => {
    // bearings all round: how far round the middle each path goes between a third of the way and the edge, with its sign
    const n = 360, st = makeStars(n, 0);
    st.angle.set(Array.from({ length: n }, (_, i) => ((i + 0.5) / n) * Math.PI * 2));
    for (const tall of [false, true]) {
      const drift = Array.from({ length: n }, (_, i) => {
        const a = starPoint(st, i, 0.3, 500, { x: 0, y: 0 }, tall), c = starPoint(st, i, 1, 500, { x: 0, y: 0 }, tall);
        return Math.atan2(a.x * c.y - a.y * c.x, a.x * c.x + a.y * c.y);
      });
      expect(drift.reduce((s, d) => s + d, 0) / n).toBeCloseTo(0, 6);
      expect(drift.filter((d) => d > 0.15).length).toBeGreaterThan(60);
      expect(drift.filter((d) => d < -0.15).length).toBeGreaterThan(60);
    }
  });

  it('moves by time, not by frames, and stands still when stopped', () => {
    const one = makeStars(40, 10), two = makeStars(40, 10);
    advance(one, 0.04, 1);
    advance(two, 0.02, 1);
    advance(two, 0.02, 1);
    for (let i = 0; i < one.n; i++) expect(one.p[i]).toBeCloseTo(two.p[i], 5);
    const still = Array.from(one.p);
    advance(one, 1, 0);
    expect(Array.from(one.p)).toEqual(still);
  });
});
