/**
 * The app's mark: a ring with an eye in it. One geometry for the favicon (index.html; test/mark.test.ts keeps it in step), the top
 * bar (ui/DevOptions.tsx) and the opening (ui/Boot.tsx), and the opening's timing: how fast the stars fly and what the eye looks like at any moment, from one clock.
 */

/** In a 16 x 16 box centred on (8, 8): the ring, and an almond of two lid curves (`w`, `h` are its half width and half height) with a pupil. */
export const MARK = { ring: 6, w: 4.3, h: 2.6, pupil: 1.3 } as const;
/** Where shut lids meet, below the middle, as a share of the half height: a lash line that sags, not a flat dash. */
const SHUT_SAG = 0.3;
/** cubic handle length for a quarter circle */
const K = 0.5523;

const n = (v: number) => Math.round(v * 100) / 100;

/** The open eye with the pupil cut out (fill-rule evenodd), in the 16 x 16 box. */
export const MARK_EYE_D = (() => {
  const { w, h, pupil: p } = MARK;
  return `M${n(8 - w)} 8Q8 ${n(8 - 2 * h)} ${n(8 + w)} 8Q8 ${n(8 + 2 * h)} ${n(8 - w)} 8ZM8 ${n(8 - p)}a${p} ${p} 0 1 0 0 ${n(2 * p)}a${p} ${p} 0 1 0 0 ${n(-2 * p)}Z`;
})();

/**
 * The outline of the eye's opening, centred on `cx`, `cy` with `unit` px to one unit of the box: `open` 0 (shut) to 1 closes the lids
 * of the almond, `widen` 0 to 1 takes the almond to the full circle of the ring. Four cubics, so both ends are exact and the way
 * between smooth.
 */
export function eyePath(unit: number, open: number, widen = 0, cx = 0, cy = 0): string {
  const w = MARK.w * unit, h = MARK.h * unit, R = MARK.ring * unit;
  const mix = (a: number, b: number) => a + (b - a) * widen;
  const at = (x: number, y: number) => `${n(cx + x)} ${n(cy + y)}`;
  const sag = h * SHUT_SAG;
  const top = sag + (-h - sag) * open, bottom = sag + (h - sag) * open; // each lid's middle
  const x = mix(w, R);
  const lid = (y: number, side: -1 | 1, from: -1 | 1) => {
    // from one corner (at `from` * x) over the lid's middle to the other
    const c1 = at(mix(from * w * 2 / 3, from * R), mix(y * 2 / 3, side * K * R));
    const c2 = at(mix(from * w / 3, from * K * R), mix(y, side * R));
    const mid = at(0, mix(y, side * R));
    const c3 = at(mix(-from * w / 3, -from * K * R), mix(y, side * R));
    const c4 = at(mix(-from * w * 2 / 3, -from * R), mix(y * 2 / 3, side * K * R));
    return `C${c1} ${c2} ${mid}C${c3} ${c4} ${at(-from * x, 0)}`;
  };
  return `M${at(-x, 0)}${lid(top, -1, -1)}${lid(bottom, 1, 1)}Z`;
}

/* ---- the timing ---- */

export interface Blink { close: number; shut: number; open: number }
export interface Pace {
  /** the flight through the stars lasts at least this long, then as long as the app needs; it glides to a stop over `glide` */
  fly: number; glide: number;
  /** the first blink starts as the flight stops; `gap` after it comes the last one, which opens on the real Earth */
  blink: Blink; gap: number; last: Blink;
  /** the Earth in the almond, then the almond widening to the ring */
  look: number; widen: number;
}
/** The first start in a tab: ready at once, the ring opens after about 4.4 s. */
export const FIRST: Pace = { fly: 900, glide: 900, blink: { close: 130, shut: 60, open: 240 }, gap: 350, last: { close: 140, shut: 120, open: 300 }, look: 650, widen: 650 };
/** A reload: about 2.5 s. */
export const AGAIN: Pace = { fly: 400, glide: 550, blink: { close: 90, shut: 40, open: 150 }, gap: 150, last: { close: 100, shut: 80, open: 200 }, look: 330, widen: 420 };

const length = (b: Blink) => b.close + b.shut + b.open;
const unit = (u: number) => Math.min(1, Math.max(0, u));

/** How open the lids are `t` ms into a blink: they fall faster and faster, and lift more slowly, settling. */
export function lids(t: number, b: Blink): number {
  if (t <= 0 || t >= length(b)) return 1;
  if (t < b.close) return 1 - (t / b.close) ** 2;
  if (t < b.close + b.shut) return 0;
  return 1 - (1 - (t - b.close - b.shut) / b.open) ** 2;
}

/** The speed of the flight at `t` ms, 1 to 0. `glideAt` is when it began to slow (not before `fly`), null while the app is still loading. */
export function speedAt(t: number, glideAt: number | null, p: Pace): number {
  return glideAt === null ? 1 : (1 - unit((t - glideAt) / p.glide)) ** 2;
}

export interface EyePose {
  open: number;
  widen: number;
  /** what is seen through the opening: false the pupil, true the scene behind the cover */
  through: boolean;
  /** the Earth fills the ring: the ring may open onto the scene */
  done: boolean;
}

/** The eye `t` ms into the opening; `glideAt` as for `speedAt`. */
export function eyeAt(t: number, glideAt: number | null, p: Pace): EyePose {
  const shut = { widen: 0, through: false, done: false };
  if (glideAt === null) return { open: 1, ...shut };
  const first = glideAt + p.glide, d = t - (first + length(p.blink) + p.gap);
  if (d < 0) return { open: lids(t - first, p.blink), ...shut };
  const after = length(p.last) + p.look;
  const u = unit((d - after) / p.widen);
  return { open: lids(d, p.last), widen: u * u * (3 - 2 * u), through: d >= p.last.close + p.last.shut / 2, done: d >= after + p.widen };
}

/** Whether the key that skips the opening is kept from the app (Z would clear the screen, H open help). The browser's own keys pass: Ctrl, Alt and Meta combinations, the F keys, Tab. */
export const swallowsSkipKey = (e: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): boolean =>
  !e.ctrlKey && !e.altKey && !e.metaKey && e.key !== 'Tab' && !/^F\d+$/.test(e.key);
