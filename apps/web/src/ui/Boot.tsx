import { useEffect, useRef, useState } from 'react';
import { dataReady } from '../api/client';
import { AGAIN, FIRST, MARK, eyeAt, eyePath, speedAt, swallowsSkipKey, type EyePose, type Pace } from '../lib/mark';
import { useBoot } from '../state/boot';
import { runtime } from '../state/runtime';
import { useStore } from '../state/store';
import { createSky, type Sky } from './boot-sky';

/** The ring before it opens, px, and its line. */
const RING_R = 46;
/** One unit of the mark's 16 x 16 box, px: the eye is the mark's own, scaled to the ring. */
const UNIT = RING_R / MARK.ring;
/** The Earth while it is seen through the almond, px of radius: a little taller than the opening. It grows with it to the ring. */
const EYE_EARTH_R = 3.2 * UNIT;
/** Data that is slow, or a source that is down, does not hold the app back longer than this. */
const MAX_MS = 6000;
/** Nor does a map of the Earth that is slow to come: after this the eye opens on the Earth as the scene draws it without. */
const MAP_MS = 4500;
const OPEN_MS = 1250;
/** A skip fades the eye with the pupil out this fast, and finishes a widening eye within this share of the opening. */
const EYE_OUT_MS = 200, SKIP_WIDEN = 0.3;
const SEEN_KEY = 'eio.booted';

const again = (): boolean => { try { const a = sessionStorage.getItem(SEEN_KEY) === '1'; sessionStorage.setItem(SEEN_KEY, '1'); return a; } catch { return false; } };
/** slow to start, fast through the middle, a long settle */
const ease = (u: number) => (u < 0.5 ? 8 * u ** 4 : 1 - (-2 * u + 2) ** 4 / 2);
/** The next frame, or a tenth of a second if none comes (a hidden tab draws none): the opening still ends. */
const tick = (fn: () => void): (() => void) => {
  let raf = 0, late = 0;
  const cancel = () => { cancelAnimationFrame(raf); clearTimeout(late); };
  const run = () => { cancel(); fn(); };
  raf = requestAnimationFrame(run);
  late = window.setTimeout(run, 100);
  return cancel;
};

/**
 * The opening: the app's mark (a ring with an eye) fills as the app really starts (the data engine, the catalogue, the launches).
 * Meanwhile stars stream past: a flight that glides to a stop once the app is ready. The eye blinks, and blinks again onto the
 * scene's own Earth, drawn small behind it, which grows to fill the ring; then the ring widens into the edge of the Earth, which
 * turns into place, and the panels slide in from their sides. A key or a click goes straight on.
 */
export function Boot() {
  const phase = useBoot((s) => s.phase);
  const count = useStore((s) => s.entities.size);
  const launches = useStore((s) => s.launches.length);
  const [engine, setEngine] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [late, setLate] = useState(false);
  const [blinked, setBlinked] = useState(false);
  const cover = useRef<HTMLDivElement>(null);
  const ring = useRef<SVGSVGElement>(null);
  const first = useRef(phase === 'wait');
  const clip = useRef<SVGPathElement>(null);
  const lid = useRef<SVGPathElement>(null);
  const iris = useRef<SVGGElement>(null);
  const stars = useRef<HTMLCanvasElement>(null);
  const sky = useRef<Sky | null>(null);
  const speed = useRef(1);
  const turned = useRef(false);
  const pose = useRef<EyePose>({ open: 1, widen: 0, through: false, done: false });
  // read once: StrictMode runs effects twice, and a second look would call a first start a reload
  const pace = useRef<Pace>();

  const paint = (p: EyePose, fade = 1) => {
    const d = eyePath(UNIT, p.open, p.widen);
    clip.current?.setAttribute('d', d);
    const l = lid.current, i = iris.current;
    if (!l || !i) return;
    l.setAttribute('d', d);
    l.style.opacity = String((1 - p.widen) * fade);
    i.style.opacity = String(p.through ? 0 : fade);
  };
  /** A hole in the cover the shape of the eye's opening, `scale` times the ring's, at `x`, `y`. */
  const hole = (p: EyePose | null, x = 0, y = 0, scale = 1) => {
    const c = cover.current;
    if (c) c.style.clipPath = p ? `path(evenodd, "M0 0H${window.innerWidth}V${window.innerHeight}H0Z${eyePath(UNIT * scale, p.open, p.widen, x, y)}")` : '';
  };
  /** the Earth's turn into the default view, once */
  const turn = () => {
    if (!turned.current) runtime.camera?.intro();
    turned.current = true;
  };
  const fly = (now: number, v: number) => {
    speed.current = v;
    if (stars.current) (sky.current ??= createSky(stars.current, RING_R))?.draw(now, v);
  };

  useEffect(() => {
    if (!first.current) return;
    void dataReady.then(() => setEngine(true));
    const long = setTimeout(() => setLate(true), MAX_MS);
    const skip = () => setSkipped(true);
    // in the capture phase, ahead of every hotkey of the app; after the opening it lets everything by (this stays mounted)
    let held = '';
    const onKey = (e: KeyboardEvent) => {
      const waiting = useBoot.getState().phase === 'wait';
      if (!waiting && !(e.repeat && e.key === held)) return;
      if (waiting) skip();
      if (!swallowsSkipKey(e)) return;
      held = e.key;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const onKeyUp = () => { held = ''; };
    window.addEventListener('pointerdown', skip);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      clearTimeout(long);
      window.removeEventListener('pointerdown', skip);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  const loaded = count > 0;
  const part = (engine ? 1 : 0) + (loaded ? 1 : 0) + (launches > 0 ? 1 : 0);
  const ready = useRef(false), forced = useRef(false);
  forced.current = late;
  ready.current = late || part === 3;
  const go = skipped || blinked;

  // one clock for the stars and the eye: they fly while the app loads; once it is ready they stop, the eye blinks, then blinks
  // onto the Earth, which grows to fill the ring
  useEffect(() => {
    if (!first.current || go) return;
    const p = (pace.current ??= again() ? AGAIN : FIRST);
    const t0 = performance.now();
    let glideAt: number | null = null, cancel = () => {};
    const step = () => {
      const now = performance.now(), t = now - t0;
      if (glideAt === null && ready.current && (forced.current || t >= MAP_MS || (runtime.camera?.earthDrawn() ?? true))) glideAt = Math.max(t, p.fly);
      const e = (pose.current = eyeAt(t, glideAt, p));
      paint(e);
      fly(now, speedAt(t, glideAt, p));
      if (e.through) {
        const x = window.innerWidth / 2, y = window.innerHeight / 2;
        turn();
        runtime.camera?.placeEarth({ x, y, r: EYE_EARTH_R + (RING_R - EYE_EARTH_R) * e.widen });
        hole(e, x, y);
      }
      if (e.done) setBlinked(true);
      else cancel = tick(step);
    };
    step();
    return () => cancel();
  }, [go]);

  // the ring opens onto the scene: one clock drives the hole in the cover, the ring at its edge and the Earth inside it
  useEffect(() => {
    if (!go || useBoot.getState().phase !== 'wait') return;
    useBoot.getState().setPhase('open');
    turn();
    const x0 = window.innerWidth / 2, y0 = window.innerHeight / 2;
    const far = Math.hypot(window.innerWidth, window.innerHeight);
    const t0 = performance.now();
    const from = pose.current; // where the eye was: the end of its sequence, or wherever a skip caught it
    const was = speed.current;
    let cancel = () => {};
    const step = () => {
      const now = performance.now(), u = Math.min(1, (now - t0) / OPEN_MS);
      // to the Earth's edge in the first two thirds, then the dark falls away beyond it
      const a = ease(Math.min(1, u / 0.68)), b = Math.max(0, (u - 0.6) / 0.4) ** 2;
      // asked every frame: the stage may still be gliding, and the picture must be let go exactly where it is
      const earth = runtime.camera?.earthDisc() ?? { x: x0, y: y0, r: Math.min(x0, y0) * 0.7 };
      const x = x0 + (earth.x - x0) * a, y = y0 + (earth.y - y0) * a, r = RING_R + (earth.r - RING_R) * a;
      // the lids are open at once; an almond still widening finishes first
      const fill = Math.min(1, u / SKIP_WIDEN);
      const e = { ...from, open: 1, widen: from.through ? from.widen + (1 - from.widen) * fill : 0 };
      paint(e, from.through ? 1 : Math.max(0, 1 - (u * OPEN_MS) / EYE_OUT_MS));
      const filling = from.through && e.widen < 1;
      const small = from.through ? (EYE_EARTH_R + (RING_R - EYE_EARTH_R) * e.widen) / RING_R : 1;
      runtime.camera?.placeEarth(a < 1 ? { x, y, r: r * small } : null);
      fly(now, was * Math.max(0, 1 - u * 3) ** 2);
      const c = cover.current, s = ring.current;
      hole(filling ? e : null, x, y, r / RING_R);
      if (c) c.style.maskImage = filling ? '' : `radial-gradient(circle at ${x}px ${y}px, transparent ${r + b * far}px, #000 ${r + b * far + 2 + b * 260}px)`;
      if (s) {
        s.style.transform = `translate(${x - RING_R - 2}px, ${y - RING_R - 2}px) scale(${r / RING_R})`;
        s.style.strokeWidth = String((1.5 * RING_R) / r + b);
        s.style.opacity = String(1 - b);
      }
      if (u < 1) cancel = tick(step);
      else useBoot.getState().setPhase('done');
    };
    step();
    return () => { cancel(); runtime.camera?.placeEarth(null); };
  }, [go]);

  if (!first.current || phase === 'done') return null;
  const text = !engine ? 'Starting the data engine' : !loaded ? 'Reading the catalogue' : `${count.toLocaleString('en-US')} objects`;
  const len = 2 * Math.PI * RING_R, size = 2 * RING_R + 4;
  return (
    <div className={phase === 'open' ? 'boot opening' : 'boot'} role="status" aria-label="EyesInOrbit is starting">
      <div ref={cover} className="boot-cover">
        <canvas ref={stars} className="boot-stars" aria-hidden="true" />
        <div className="boot-text">
          <div className="boot-name">EyesInOrbit</div>
          <div className="boot-line" key={text.replace(/[\d,]+/, '')}>{text}</div>
        </div>
      </div>
      <svg ref={ring} className="boot-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: `translate(calc(50vw - ${size / 2}px), calc(50vh - ${size / 2}px))` }} aria-hidden="true">
        <g className="boot-eye" transform={`translate(${size / 2} ${size / 2})`}>
          <clipPath id="boot-clip"><path ref={clip} d={eyePath(UNIT, 1)} /></clipPath>
          <g clipPath="url(#boot-clip)">
            <g ref={iris}>
              <rect x={-RING_R} y={-RING_R} width={2 * RING_R} height={2 * RING_R} fill="var(--sel)" />
              <circle r={MARK.pupil * UNIT} fill="var(--boot-bg)" />
            </g>
          </g>
          <path ref={lid} className="boot-lid" d={eyePath(UNIT, 1)} />
        </g>
        <circle className="boot-track" cx={size / 2} cy={size / 2} r={RING_R} />
        <circle className="boot-arc" cx={size / 2} cy={size / 2} r={RING_R} strokeDasharray={len} strokeDashoffset={phase === 'open' ? 0 : len * (1 - (0.12 + 0.88 * (part / 3)))} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
    </div>
  );
}
