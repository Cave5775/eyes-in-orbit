import { useEffect, useRef, useState } from 'react';
import { dataReady } from '../api/client';
import { useBoot } from '../state/boot';
import { runtime } from '../state/runtime';
import { useStore } from '../state/store';

/** The ring before it opens, px, and its line. */
const RING_R = 46;
/** It is on screen at least this long the first time in a tab, and on a reload. */
const MIN_MS = 1900, MIN_AGAIN_MS = 700;
/** Data that is slow, or a source that is down, does not hold the app back longer than this. */
const MAX_MS = 6000;
const OPEN_MS = 1250;
const SEEN_KEY = 'eio.booted';

const again = (): boolean => { try { const a = sessionStorage.getItem(SEEN_KEY) === '1'; sessionStorage.setItem(SEEN_KEY, '1'); return a; } catch { return false; } };
/** slow to start, fast through the middle, a long settle */
const ease = (u: number) => (u < 0.5 ? 8 * u ** 4 : 1 - (-2 * u + 2) ** 4 / 2);

/**
 * The opening: the app's mark (a ring with a dot) fills as the app really starts (the data engine, the catalogue, the launches),
 * then the ring widens into the edge of the Earth, which turns into place behind it, and the panels slide in from their sides.
 * A key or a click goes straight on.
 */
export function Boot() {
  const phase = useBoot((s) => s.phase);
  const count = useStore((s) => s.entities.size);
  const launches = useStore((s) => s.launches.length);
  const [engine, setEngine] = useState(false);
  const [hurry, setHurry] = useState(false);
  const [min, setMin] = useState(false);
  const cover = useRef<HTMLDivElement>(null);
  const ring = useRef<SVGSVGElement>(null);
  const first = useRef(phase === 'wait');

  useEffect(() => {
    if (!first.current) return;
    void dataReady.then(() => setEngine(true));
    const short = setTimeout(() => setMin(true), again() ? MIN_AGAIN_MS : MIN_MS);
    const long = setTimeout(() => setHurry(true), MAX_MS);
    const skip = () => setHurry(true);
    window.addEventListener('pointerdown', skip);
    window.addEventListener('keydown', skip);
    return () => {
      clearTimeout(short);
      clearTimeout(long);
      window.removeEventListener('pointerdown', skip);
      window.removeEventListener('keydown', skip);
    };
  }, []);

  const loaded = count > 0;
  const part = (engine ? 1 : 0) + (loaded ? 1 : 0) + (launches > 0 ? 1 : 0);
  const go = hurry || (min && part === 3);

  // the ring opens onto the scene: one clock drives the hole in the cover and the ring at its edge
  useEffect(() => {
    if (!go || useBoot.getState().phase !== 'wait') return;
    useBoot.getState().setPhase('open');
    runtime.camera?.intro();
    const x0 = window.innerWidth / 2, y0 = window.innerHeight / 2;
    const earth = runtime.camera?.earthDisc() ?? { x: x0, y: y0, r: Math.min(x0, y0) * 0.7 };
    const far = Math.hypot(window.innerWidth, window.innerHeight);
    const t0 = performance.now();
    let raf = 0;
    const step = () => {
      const u = Math.min(1, (performance.now() - t0) / OPEN_MS);
      // to the Earth's edge in the first two thirds, then the dark falls away beyond it
      const a = ease(Math.min(1, u / 0.68)), b = Math.max(0, (u - 0.6) / 0.4) ** 2;
      const x = x0 + (earth.x - x0) * a, y = y0 + (earth.y - y0) * a, r = RING_R + (earth.r - RING_R) * a;
      const c = cover.current, s = ring.current;
      if (c) c.style.maskImage = `radial-gradient(circle at ${x}px ${y}px, transparent ${r + b * far}px, #000 ${r + b * far + 2 + b * 260}px)`;
      if (s) {
        s.style.transform = `translate(${x - RING_R - 2}px, ${y - RING_R - 2}px) scale(${r / RING_R})`;
        s.style.strokeWidth = String((1.5 * RING_R) / r + b);
        s.style.opacity = String(1 - b);
      }
      if (u < 1) raf = requestAnimationFrame(step);
      else useBoot.getState().setPhase('done');
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [go]);

  if (!first.current || phase === 'done') return null;
  const text = !engine ? 'Starting the data engine' : !loaded ? 'Reading the catalogue' : `${count.toLocaleString('en-US')} objects`;
  const len = 2 * Math.PI * RING_R, size = 2 * RING_R + 4;
  return (
    <div className={phase === 'open' ? 'boot opening' : 'boot'} role="status" aria-label="EyesInOrbit is starting">
      <div ref={cover} className="boot-cover">
        <div className="boot-text">
          <div className="boot-name">EyesInOrbit</div>
          <div className="boot-line" key={text.replace(/[\d,]+/, '')}>{text}</div>
        </div>
      </div>
      <svg ref={ring} className="boot-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: `translate(calc(50vw - ${size / 2}px), calc(50vh - ${size / 2}px))` }} aria-hidden="true">
        <circle className="boot-track" cx={size / 2} cy={size / 2} r={RING_R} />
        <circle className="boot-arc" cx={size / 2} cy={size / 2} r={RING_R} strokeDasharray={len} strokeDashoffset={phase === 'open' ? 0 : len * (1 - (0.12 + 0.88 * (part / 3)))} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
        <circle className="boot-dot" cx={size / 2} cy={size / 2} r="7" />
      </svg>
    </div>
  );
}
