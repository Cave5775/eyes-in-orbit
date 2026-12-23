import { describe, expect, it } from 'vitest';
import { SPAN_DEF, SPAN_MAX, SPAN_MIN, clampSpan, easeCentre, tickLabel, tickSteps, ticks, zoomSpan } from '../src/lib/timeline';

const T0 = Date.UTC(2026, 11, 23, 0, 0);

describe('the timeline scale', () => {
  it('keeps labels apart at every zoom and width', () => {
    for (let span = SPAN_MIN; span <= SPAN_MAX; span *= 1.3) for (const w of [160, 400, 900, 1800]) {
      const { major, minor } = tickSteps(span, w);
      expect((major / span) * w, `${span} ms on ${w} px`).toBeGreaterThanOrEqual(60);
      expect(major % minor).toBe(0);
      expect(ticks(T0, T0 + span, { major, minor }).length).toBeLessThan(400);
    }
  });
  it('zooms with the wheel inside its limits', () => {
    expect(zoomSpan(SPAN_DEF, -100)).toBeLessThan(SPAN_DEF);
    expect(zoomSpan(SPAN_DEF, 1e6)).toBe(SPAN_MAX);
    expect(zoomSpan(SPAN_DEF, -1e6)).toBe(SPAN_MIN);
    expect(clampSpan(NaN)).toBe(SPAN_DEF);
  });
  it('labels midnight with the date and the rest with the time', () => {
    expect(tickLabel(T0)).toBe('23 Dec');
    expect(tickLabel(T0 + 3.9e6)).toBe('01:05');
  });
  it('catches up after a jump without overshooting, from one span away at most', () => {
    const span = 1e6;
    let c = 0;
    c = easeCentre(c, 1e9, span, 16);
    expect(c).toBeGreaterThanOrEqual(1e9 - span);
    for (let i = 0; i < 100; i++) { const n = easeCentre(c, 1e9, span, 16); expect(n).toBeGreaterThanOrEqual(c); expect(n).toBeLessThanOrEqual(1e9); c = n; }
    expect(c).toBe(1e9);
  });
});
