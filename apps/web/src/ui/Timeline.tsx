import { formatCountdown, type Launch } from '@eio/core';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { fmtUtc } from '../lib/format';
import { SPAN_DEF, easeCentre, tickLabel, tickSteps, ticks, zoomSpan } from '../lib/timeline';
import { clock } from '../state/runtime';
import { jumpToSimTime, skipToLaunch } from '../state/seek';
import { useStore } from '../state/store';

/** Dragging closer than this to the present snaps back to live, px. */
const SNAP_PX = 6;

/**
 * The timeline: a tape of simulation time under a fixed needle in the middle. Drag it to move through time, wheel over it to zoom,
 * click a launch to go to its liftoff. Drawn on a canvas, and only when something moved by a visible amount.
 */
export function Timeline() {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const span = useRef(SPAN_DEF);
  const dirty = useRef(true);

  useEffect(() => {
    const el = host.current!, cv = canvas.current!, tipEl = tip.current!;
    const g = cv.getContext('2d')!;
    let w = 1, h = 1, raf = 0, drawn = NaN, drawnNow = 0, last = performance.now(), shown = clock.now();
    let hits: { x: number; launch: Launch }[] = [], hover: Launch | null = null;
    let drag: { id: number; x: number; t: number; moved: boolean } | null = null;
    let ink: Record<'ink' | 'dim' | 'faint' | 'sun' | 'ok' | 'launch' | 'font', string>;
    const readInk = () => {
      const c = getComputedStyle(el), v = (n: string) => c.getPropertyValue(n).trim();
      ink = { ink: v('--ink'), dim: v('--ink-2'), faint: v('--rule-2'), sun: v('--sel'), ok: v('--ok'), launch: v('--c-launch-vehicles'), font: c.fontFamily };
      if (ink.sun.startsWith('var')) ink.sun = ink.ink;
      dirty.current = true;
    };
    readInk();
    const size = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = Math.max(1, el.clientWidth); h = Math.max(1, el.clientHeight);
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      dirty.current = true;
    };
    const ro = new ResizeObserver(size);
    ro.observe(el);
    size();
    const skin = new MutationObserver(readInk);
    skin.observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin'] });

    const draw = (centre: number) => {
      const ms = span.current / w, from = centre - (w / 2) * ms, x = (t: number) => (t - from) / ms;
      g.clearRect(0, 0, w, h);
      const base = h - 17;
      g.font = `10.5px ${ink.font}`;
      g.textAlign = 'center';
      g.textBaseline = 'alphabetic';
      for (const k of ticks(from - 60 * ms, from + (w + 60) * ms, tickSteps(span.current, w))) {
        const px = Math.round(x(k.t)) + 0.5;
        g.strokeStyle = k.day ? ink.ink : k.major ? ink.dim : ink.faint;
        g.beginPath();
        g.moveTo(px, base);
        g.lineTo(px, base - (k.day ? 14 : k.major ? 9 : 5));
        g.stroke();
        if (k.major) { g.fillStyle = k.day ? ink.ink : ink.dim; g.fillText(tickLabel(k.t), px, h - 4); }
      }
      // the present, when the needle is somewhere else
      const present = Date.now(), pxNow = x(present);
      if (Math.abs(present - clock.now()) > 1500 && pxNow > -20 && pxNow < w + 20) {
        g.fillStyle = ink.ok;
        g.fillRect(Math.round(pxNow) - 1, 6, 2, base - 6);
        g.textAlign = pxNow > w / 2 ? 'left' : 'right';
        g.fillText('Now', pxNow + (pxNow > w / 2 ? 5 : -5), 14);
      }
      // launches: a flag at liftoff, named where there is room
      hits = [];
      let free = -Infinity;
      g.textAlign = 'left';
      const flags = useStore.getState().launches.map((l) => ({ l, px: x(Date.parse(l.net)) })).filter((f) => f.px > -160 && f.px < w + 10).sort((a, b) => a.px - b.px);
      for (const [n, { l, px }] of flags.entries()) {
        hits.push({ x: px, launch: l });
        const on = l === hover;
        g.fillStyle = ink.launch;
        g.beginPath();
        g.moveTo(px, base); g.lineTo(px - 4.5, base - 9); g.lineTo(px + 4.5, base - 9);
        g.fill();
        g.fillRect(px - 0.5, base - 22, 1, 14);
        const full = l.mission?.name ?? l.name, name = full.length > 22 ? `${full.slice(0, 21)}…` : full;
        const end = px + 5 + g.measureText(name).width;
        if (px > free && end < (flags[n + 1]?.px ?? w) - 4) {
          g.fillStyle = on ? ink.ink : ink.dim;
          g.fillText(name, px + 5, base - 15);
          free = end;
        }
      }
      // the needle
      g.fillStyle = ink.sun;
      const c = Math.round(w / 2);
      g.fillRect(c - 0.75, 0, 1.5, base);
      g.beginPath();
      g.moveTo(c - 5, 0); g.lineTo(c + 5, 0); g.lineTo(c, 6);
      g.fill();
      el.setAttribute('aria-valuetext', `${fmtUtc(centre)} UTC`);
      el.setAttribute('aria-valuenow', String(Math.round(centre / 1000)));
    };

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const t = performance.now(), now = clock.now();
      const ms = span.current / w;
      const jump = Math.abs(now - shown) > 40 * ms && !drag;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      shown = drag || still || (!jump && !easing) ? now : easeCentre(shown, now, span.current, Math.min(100, t - last));
      easing = shown !== now && !drag;
      last = t;
      // the present mark moves too, one second at a time
      if (!dirty.current && Math.abs(shown - drawn) < ms * 0.3 && t - drawnNow < 1000) return;
      drawn = shown;
      drawnNow = t;
      dirty.current = false;
      draw(shown);
    };
    let easing = false;
    loop();

    const at = (e: { clientX: number }) => e.clientX - el.getBoundingClientRect().left;
    const launchAt = (x: number) => hits.reduce<{ d: number; l: Launch | null }>((m, k) => { const d = Math.abs(k.x - x); return d < m.d ? { d, l: k.launch } : m; }, { d: 9, l: null }).l;
    const setHover = (l: Launch | null, x = 0) => {
      if (l !== hover) { hover = l; dirty.current = true; }
      tipEl.style.display = l ? 'block' : 'none';
      el.style.cursor = l ? 'pointer' : '';
      if (!l) return;
      tipEl.textContent = `${l.mission?.name ?? l.name}, ${formatCountdown(Date.parse(l.net) - clock.now())}`;
      tipEl.style.left = `${Math.min(w - tipEl.offsetWidth, Math.max(0, x - tipEl.offsetWidth / 2))}px`;
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      el.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, t: clock.now(), moved: false };
    };
    const move = (e: PointerEvent) => {
      if (!drag) return setHover(launchAt(at(e)), at(e));
      if (e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 4) return;
      drag.moved = true;
      setHover(null);
      el.classList.add('dragging');
      jumpToSimTime(drag.t - (dx * span.current) / w);
    };
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const { moved } = drag;
      drag = null;
      el.classList.remove('dragging');
      if (moved) {
        if (Math.abs(clock.now() - Date.now()) < (SNAP_PX * span.current) / w) clock.goLive();
        return;
      }
      const l = launchAt(at(e));
      if (l) { skipToLaunch(l); useStore.getState().focusLaunch(l); }
    };
    const leave = () => { if (!drag) setHover(null); };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      span.current = zoomSpan(span.current, e.deltaMode === 1 ? e.deltaY * 24 : e.deltaY);
      dirty.current = true;
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('wheel', wheel, { passive: false });
    const unsub = useStore.subscribe((s, p) => { if (s.launches !== p.launches) dirty.current = true; });
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      skin.disconnect();
      unsub();
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('wheel', wheel);
    };
  }, []);

  const onKey = (e: KeyboardEvent) => {
    const step = span.current / (e.shiftKey ? 8 : 64);
    if (e.key === 'ArrowLeft') jumpToSimTime(clock.now() - step);
    else if (e.key === 'ArrowRight') jumpToSimTime(clock.now() + step);
    else if (e.key === '+' || e.key === '=') { span.current = zoomSpan(span.current, -300); dirty.current = true; }
    else if (e.key === '-') { span.current = zoomSpan(span.current, 300); dirty.current = true; }
    else if (e.key === 'Home') clock.goLive();
    else return;
    e.preventDefault();
  };
  return (
    <div ref={host} className="timeline" role="slider" tabIndex={0} aria-label="Timeline" aria-valuenow={0} onKeyDown={onKey} title="">
      <canvas ref={canvas} />
      <div ref={tip} className="timeline-tip" />
    </div>
  );
}
