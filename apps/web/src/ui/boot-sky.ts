/** Draws lib/starfield.ts on the opening's cover (ui/Boot.tsx). Nothing is allocated per frame. */
import { TINTS, advance, makeStars, starPoint } from '../lib/starfield';

export interface Sky {
  /** the frame at `now` ms, flying at `speed` 0 to 1 */
  draw(now: number, speed: number): void;
}

/** a streak is the way a star goes while a camera's shutter is open this long, s: it agrees with the motion at every speed */
const SHUTTER_S = 1 / 45;

/** `ring` is the radius of the mark in the middle, px: stars are dim within it and near it, so that the eye reads. */
export function createSky(canvas: HTMLCanvasElement, ring: number): Sky | null {
  const g = canvas.getContext('2d');
  if (!g) return null;
  const st = makeStars(420, 260);
  const at = { x: 0, y: 0 }, tail = { x: 0, y: 0 };
  let last = 0;
  return {
    draw(now, speed) {
      // a busy main thread drops frames: the stars slow for a moment rather than jump
      const dt = last ? Math.min(0.05, Math.max(0, (now - last) / 1000)) : 0;
      last = now;
      advance(st, dt, speed);
      const dpr = Math.min(window.devicePixelRatio || 1, 2), w = window.innerWidth, h = window.innerHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      g.setTransform(dpr, 0, 0, dpr, (w / 2) * dpr, (h / 2) * dpr);
      g.clearRect(-w / 2, -h / 2, w, h);
      g.lineCap = 'round';
      const reach = Math.hypot(w, h) / 2, tall = h > w;
      for (let i = 0; i < st.n; i++) {
        const p = st.p[i], flyer = i < st.flyers;
        starPoint(st, i, p, reach, at, tall);
        const calm = Math.min(1, Math.max(0, (Math.hypot(at.x, at.y) - ring) / (ring * 1.6)));
        if (calm <= 0 || Math.abs(at.x) > w / 2 + 40 || Math.abs(at.y) > h / 2 + 40) continue;
        // flyers come out of the dark; all twinkle a little
        const alpha = st.bright[i] * calm * (flyer ? Math.min(1, p * 4) : Math.min(1, p * 20, (1 - p) * 20)) * (1 + 0.14 * Math.sin(now / 430 + st.phase[i]));
        const size = st.size[i] * (flyer ? 0.6 + p : 1);
        g.globalAlpha = Math.min(1, alpha);
        const back = flyer ? Math.min(p, st.rate[i] * speed * SHUTTER_S) : 0;
        if (back > 0) starPoint(st, i, p - back, reach, tail, tall);
        if (back > 0 && Math.abs(at.x - tail.x) + Math.abs(at.y - tail.y) > 0.6) {
          g.strokeStyle = TINTS[st.tint[i]];
          g.lineWidth = size;
          g.beginPath();
          g.moveTo(tail.x, tail.y);
          g.lineTo(at.x, at.y);
          g.stroke();
        } else {
          g.fillStyle = TINTS[st.tint[i]];
          g.beginPath();
          g.arc(at.x, at.y, size / 2 + 0.15, 0, 6.2832);
          g.fill();
        }
      }
      g.globalAlpha = 1;
    },
  };
}
