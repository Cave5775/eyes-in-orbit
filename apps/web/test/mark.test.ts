import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGAIN, FIRST, MARK, MARK_EYE_D, eyeAt, eyePath, lids, speedAt, swallowsSkipKey, type Pace } from '../src/lib/mark';

/** every 5 ms of a run that became ready at `ready` */
const run = (ready: number, p: Pace) => {
  const glideAt = Math.max(ready, p.fly);
  const poses = [];
  for (let t = 0; ; t += 5) {
    const g = t >= glideAt ? glideAt : null;
    const pose = eyeAt(t, g, p);
    poses.push({ t, speed: speedAt(t, g, p), ...pose });
    if (pose.done) return poses;
  }
};
const blinks = (poses: { open: number }[]) => poses.filter((p, i) => p.open < 1 && (i === 0 || poses[i - 1].open === 1)).length;

describe('the mark', () => {
  it('is the same eye in the favicon', () => {
    expect(readFileSync(new URL('../index.html', import.meta.url), 'utf8')).toContain(MARK_EYE_D);
  });

  it('goes from an almond to the circle of the ring, and shuts to a line', () => {
    expect(eyePath(1, 1)).toContain(`0 ${-MARK.h}`);
    expect(eyePath(1, 1).startsWith(`M${-MARK.w} 0`)).toBe(true);
    expect(eyePath(1, 1, 1)).toContain(`M${-MARK.ring} 0C${-MARK.ring} -3.31 -3.31 ${-MARK.ring} 0 ${-MARK.ring}`);
    const mids = [...eyePath(1, 0).matchAll(/C[^C]*? 0 (-?[\d.]+)C/g)].map((m) => Number(m[1]));
    expect(mids).toHaveLength(2);
    expect(mids[0]).toBe(mids[1]);
  });

  it('can be drawn anywhere', () => {
    expect(eyePath(1, 1, 0, 100, 50).startsWith(`M${100 - MARK.w} 50`)).toBe(true);
  });

  it('lids fall faster than they lift', () => {
    const b = FIRST.blink;
    expect(b.close).toBeLessThan(b.open);
    expect([lids(0, b), lids(b.close, b), lids(b.close + b.shut + b.open, b)]).toEqual([1, 0, 1]);
  });
});

describe('the opening clock', () => {
  it('takes its time even when the data is ready at once', () => {
    for (const [p, least, most] of [[FIRST, 4000, 4500], [AGAIN, 2300, 2700]] as const) {
      const t = run(0, p).at(-1)!.t;
      expect(t).toBeGreaterThanOrEqual(least);
      expect(t).toBeLessThanOrEqual(most);
    }
  });

  it('flies until the app is ready, stops, and only then blinks twice', () => {
    for (const ready of [0, 3000, 6000]) {
      const poses = run(ready, FIRST);
      expect(blinks(poses)).toBe(2);
      for (const p of poses) if (p.open < 1) expect(p.speed).toBe(0);
      expect(poses.find((p) => p.t === Math.max(ready, FIRST.fly))!.speed).toBe(1);
    }
  });

  it('slows without a step', () => {
    const poses = run(2000, FIRST);
    for (let i = 1; i < poses.length; i++) {
      expect(poses[i].speed).toBeLessThanOrEqual(poses[i - 1].speed);
      expect(poses[i - 1].speed - poses[i].speed).toBeLessThan(0.02);
    }
  });

  it('shows the scene only from behind the shut lids of the last blink', () => {
    const poses = run(0, FIRST);
    const i = poses.findIndex((p) => p.through);
    expect(poses[i].open).toBe(0);
    expect(blinks(poses.slice(0, i))).toBe(2);
    expect(poses.slice(i).every((p) => p.through)).toBe(true);
  });

  it('widens only after the Earth has been seen in the almond', () => {
    for (const p of run(0, FIRST)) if (p.widen > 0) expect([p.open, p.through]).toEqual([1, true]);
    expect(run(0, FIRST).at(-1)!.widen).toBe(1);
  });
});

describe('the key that skips the opening', () => {
  const key = (k: string, over: Partial<{ ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, ...over });
  it('is kept from the app', () => {
    for (const k of ['z', 'h', 'Escape', 'Enter', ' ', 'f']) expect(swallowsSkipKey(key(k)), k).toBe(true);
  });
  it('passes when it is the browser\'s', () => {
    for (const e of [key('r', { ctrlKey: true }), key('ArrowLeft', { altKey: true }), key('t', { metaKey: true }), key('Tab'), key('F5'), key('F12')]) expect(swallowsSkipKey(e), e.key).toBe(false);
  });
});
