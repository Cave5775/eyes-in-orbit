/**
 * The opening's flight through the stars (ui/boot-sky.ts draws it). A star's life is one number, `p`: 0 far ahead by the middle of the
 * view, 1 past the edge. Its path is not the straight ray of a flat projection: the view is a wide lens, which stretches what is near
 * along the long side of the window and presses it in along the short one, so paths curve more the nearer they get and the space
 * reads as wide. Nothing turns about the middle: a path bent one way has its mirror image bent the other.
 */

export interface Stars {
  /** how many there are; the first `flyers` stream past, the rest are far off and barely move */
  n: number; flyers: number;
  p: Float32Array; angle: Float32Array;
  /** share of its life a star covers in a second at full speed */
  rate: Float32Array;
  size: Float32Array; bright: Float32Array; phase: Float32Array; tint: Uint8Array;
}

/** how strongly the lens bends, far out */
const LENS = 0.45;
export const TINTS = ['#ffffff', '#cfdcff', '#ffe9cc', '#a9c2ff'] as const;
/** the golden angle: a star comes back somewhere else, evenly spread */
const NEXT = 2.399963;

export function makeStars(flyers: number, deep: number, seed = 7): Stars {
  let s = seed; // mulberry32: the same sky every time
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let z = Math.imul(s ^ (s >>> 15), 1 | s);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
  const n = flyers + deep;
  const st: Stars = {
    n, flyers, p: new Float32Array(n), angle: new Float32Array(n), rate: new Float32Array(n),
    size: new Float32Array(n), bright: new Float32Array(n), phase: new Float32Array(n), tint: new Uint8Array(n),
  };
  for (let i = 0; i < n; i++) {
    const far = i >= flyers, near = rnd();
    st.p[i] = rnd();
    st.angle[i] = rnd() * Math.PI * 2;
    st.rate[i] = far ? 0.015 + 0.035 * near : 0.3 + 0.7 * near * near;
    // most are faint and small, a few stand out
    const glow = rnd() ** 3;
    st.size[i] = far ? 0.8 + 0.9 * glow : 0.8 + 1.7 * glow;
    st.bright[i] = far ? 0.32 + 0.55 * glow : 0.45 + 0.55 * glow;
    st.phase[i] = rnd() * Math.PI * 2;
    const t = rnd();
    st.tint[i] = t < 0.55 ? 0 : t < 0.75 ? 1 : t < 0.9 ? 2 : 3;
  }
  return st;
}

/** `dt` seconds of flight at `speed` 0 to 1. */
export function advance(st: Stars, dt: number, speed: number): void {
  for (let i = 0; i < st.n; i++) {
    const p = st.p[i] + st.rate[i] * speed * dt;
    if (p >= 1) st.angle[i] += NEXT;
    st.p[i] = p % 1;
  }
}

/** Where star `i` is at `p`, from the middle of the view, into `out`; `reach` is the distance to the view's corners, `tall` a portrait view. */
export function starPoint(st: Stars, i: number, p: number, reach: number, out: { x: number; y: number }, tall = false): { x: number; y: number } {
  const far = i >= st.flyers, a = st.angle[i];
  // those that fly gather speed as they near; the far ones are spread evenly over the view
  const r = reach * (far ? Math.sqrt(p) : 0.02 + 1.4 * p ** 1.8);
  const bend = LENS * Math.tanh((r / reach) ** 1.5) * (tall ? -1 : 1); // levels off, with no corner in the path
  out.x = r * Math.cos(a) * (1 + bend);
  out.y = r * Math.sin(a) * (1 - bend);
  return out;
}
