/** The time bar's scale (pure): which ticks to draw for a span of time, how to label them, and how the wheel and a jump move it. */

const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
/** Shortest and longest time across the bar, ms. */
export const SPAN_MIN = 10 * M;
export const SPAN_MAX = 60 * D;
export const SPAN_DEF = 8 * H;
/** A labelled tick needs this much room, px. */
const LABEL_PX = 78;

/** labelled step, and the plain steps between */
const STEPS: readonly [number, number][] = [
  [M, 15 * S], [2 * M, 30 * S], [5 * M, M], [10 * M, 2 * M], [15 * M, 5 * M], [30 * M, 5 * M], [H, 15 * M], [2 * H, 30 * M], [3 * H, H], [6 * H, H], [12 * H, 3 * H], [D, 6 * H], [2 * D, 12 * H], [5 * D, D], [10 * D, 2 * D], [20 * D, 5 * D], [50 * D, 10 * D],
];

export const clampSpan = (ms: number): number => Math.min(SPAN_MAX, Math.max(SPAN_MIN, Number.isFinite(ms) ? ms : SPAN_DEF));
/** The span after a wheel step (`deltaY` px): scrolling up zooms in. */
export const zoomSpan = (span: number, deltaY: number): number => clampSpan(span * Math.exp(Math.max(-20, Math.min(20, deltaY * 0.0016))));

export function tickSteps(span: number, width: number): { major: number; minor: number } {
  const need = (span / Math.max(1, width)) * LABEL_PX;
  const [major, minor] = STEPS.find(([m]) => m >= need) ?? STEPS[STEPS.length - 1];
  return { major, minor };
}

export interface Tick { t: number; major: boolean; /** midnight UTC */ day: boolean }
/** Ticks from `from` to `to`. Steps longer than a day count from the epoch, so they stay on midnights and do not jump while the bar moves. */
export function ticks(from: number, to: number, steps: { major: number; minor: number }): Tick[] {
  const out: Tick[] = [];
  for (let t = Math.ceil(from / steps.minor) * steps.minor; t <= to; t += steps.minor) out.push({ t, major: t % steps.major === 0, day: t % D === 0 });
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function tickLabel(t: number): string {
  const d = new Date(t);
  if (t % D === 0) return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** Where the bar is drawn while it catches up with the clock after a jump: it starts at most one span away, and covers most of the way in a few frames. */
export function easeCentre(shown: number, now: number, span: number, dtMs: number): number {
  const gap = now - shown;
  if (Math.abs(gap) < span / 4000) return now;
  const from = Math.abs(gap) > span ? now - Math.sign(gap) * span : shown;
  return from + (now - from) * (1 - Math.exp(-dtMs / 110));
}
