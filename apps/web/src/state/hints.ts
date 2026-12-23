import { create } from 'zustand';
import { GAP_MS, HINTS_KEY, SHOW_MS, chooseHint, parseHints, type HintFacts, type HintId } from '../lib/hints';
import { handlesEnterItself } from '../lib/focus-search';
import { liftoffMsOf } from '../lib/launch-seek';
import { surfaceBodyFor } from '../lib/surface';
import { SPAN_DEF } from '../lib/timeline';
import { COMPACT_W, PANEL_IDS, isStream, placeOf, type StorageLike } from '../lib/workspace';
import { useBoot } from './boot';
import { clock } from './runtime';
import { useStore } from './store';
import { useView } from './view';
import { useWorkspace } from './workspace';

/**
 * Which hint is up (lib/hints.ts), remembered under one key (`eio.hints.v1`), and what makes hints happen. The triggers only
 * watch: the stores, and the window's own key, pointer and wheel events. No component that causes an event knows about hints.
 */
interface HintState {
  current: HintId | null;
  on: boolean;
  seen: readonly HintId[];
  /** let the hint that is up run out, or show the next one that is due; `blocked`: something is in the way */
  update(facts: Omit<HintFacts, 'seenCount'>, ctx: { blocked: boolean; touch: boolean }): void;
  /** the person has done what these teach: never show them, and close the one that is up */
  learn(...ids: HintId[]): void;
  dismiss(): void;
  /** hovered or focused: the time to read stands still */
  hold(on: boolean): void;
  setOn(on: boolean): void;
  /** Settings, Show again */
  reset(): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function createHintStore(storage: StorageLike | null = defaultStorage(), now: () => number = () => Date.now()) {
  const load = () => {
    try { return parseHints(storage?.getItem(HINTS_KEY)); } catch { return parseHints(null); }
  };
  const save = (off: boolean, seen: readonly HintId[]) => {
    try { storage?.setItem(HINTS_KEY, JSON.stringify({ off, seen })); } catch { /* private window: it lasts as long as the page */ }
  };
  // what is left of the time on screen, counted from `since`; nothing new before `quietUntil`
  let left = 0, since = 0, held = false, quietUntil = 0;
  const first = load();

  return create<HintState>((set, get) => {
    const close = () => {
      if (!get().current) return;
      quietUntil = now() + GAP_MS;
      held = false;
      set({ current: null });
    };
    /** add to what was seen, here and in another tab since this one loaded */
    const remember = (ids: readonly HintId[]) => {
      const seen = [...new Set([...load().seen, ...get().seen, ...ids])];
      set({ seen });
      save(!get().on, seen);
    };
    return {
      current: null,
      on: !first.off,
      seen: first.seen,
      update: (facts, { blocked, touch }) => {
        if (get().current) {
          if (blocked || (!held && now() - since >= left)) close();
          return;
        }
        if (!get().on || blocked || now() < quietUntil) return;
        const id = chooseHint({ ...facts, seenCount: get().seen.length }, [...get().seen, ...load().seen], touch);
        if (!id) return;
        left = SHOW_MS;
        since = now();
        set({ current: id });
        remember([id]); // seen the moment it is on screen
      },
      learn: (...ids) => {
        const fresh = ids.filter((id) => !get().seen.includes(id));
        if (fresh.length) remember(fresh);
        const up = get().current;
        if (up && ids.includes(up)) close();
      },
      dismiss: close,
      hold: (on) => {
        if (!get().current || on === held) return;
        held = on;
        if (on) left -= now() - since;
        else { since = now(); left = Math.max(left, 2_000); } // never gone the instant the pointer leaves
      },
      setOn: (on) => {
        if (on === get().on) return;
        set({ on });
        save(!on, get().seen);
        if (!on) close();
      },
      reset: () => {
        close();
        quietUntil = 0;
        set({ seen: [] });
        save(!get().on, []);
      },
    };
  });
}

export const useHints = createHintStore();

// ------------------------------------------------------------------ what the hints watch

const TICK_MS = 500;
/** a press on the globe that moves this far is a drag, px */
const DRAG_PX = 5;
const NOT_TEXT = new Set(['button', 'checkbox', 'radio', 'range', 'submit', 'reset']);

export const touchOnly = (): boolean => !!window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;

function typing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && !NOT_TEXT.has((el as HTMLInputElement).type));
}

const popoverOpen = () => !!document.querySelector('.popover, .tag-suggest, [aria-modal="true"]');

/** Something is in the way: the opening, a popover, menu or dialog, a drag, typing, the Sky view, panels put away, a hidden tab. */
const inTheWay = (): boolean =>
  useBoot.getState().phase !== 'done' || useView.getState().sky.phase !== 'off' || useWorkspace.getState().clear || document.hidden
  || document.body.classList.contains('gesture') || !!document.querySelector('.timeline.dragging') || popoverOpen() || typing();

/** Start watching; returns how to stop. Called once, by the chip (ui/Hint.tsx). */
export function startHints(): () => void {
  const learn = (...ids: HintId[]) => useHints.getState().learn(...ids);
  let selections = useStore.getState().selectedId ? 1 : 0;
  let readyMs = 0, offLiveMs = 0, crowdedMs = 0, last = Date.now();

  const unsubStore = useStore.subscribe((s, p) => {
    if (s.selectedId && s.selectedId !== p.selectedId) selections++;
    if (s.clock === p.clock) return;
    if (s.clock.mode === 'live') {
      if (p.clock.mode !== 'live') learn('live');
    } else if (s.launches.some((l) => Math.abs((liftoffMsOf(l) ?? Infinity) - s.clock.nowMs) < 2_000)) learn('liftoff'); // a jump to a liftoff
  });
  const unsubWorkspace = useWorkspace.subscribe((s, p) => {
    if (s.clear && !p.clear) learn('clear');
    if (s.ws === p.ws) return;
    // a free window that is now in a dock
    for (const id of p.ws.front) {
      if (typeof placeOf(s.ws, id) !== 'object') continue;
      if (isStream(id)) learn('video', 'dock');
      else learn('dock');
    }
  });
  const unsubView = useView.subscribe((v, p) => { if (v.help && !p.help) learn('help'); });

  // the keys and the two buttons that do the same
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat || typing() || useView.getState().sky.phase !== 'off') return;
    const k = e.key.toLowerCase(), selected = !!useStore.getState().selectedId;
    if (k === 'f' && !e.shiftKey && selected) learn('frame');
    else if (k === 's' && !e.shiftKey && selected) learn('level');
    else if (k === 'enter' && !e.shiftKey && !popoverOpen() && !handlesEnterItself(e.target)) learn('search');
  };
  const onClick = (e: MouseEvent) => {
    const button = (e.target as Element | null)?.closest?.('.sel-actions button, .scene-tools button');
    const label = button?.textContent ?? '';
    if (label.startsWith('Fit') && button?.closest('.sel-actions')) learn('frame');
    else if (label.startsWith('Surface')) learn('level');
  };
  // turning or zooming the globe
  const onGlobe = (e: Event) => !!(e.target as Element | null)?.closest?.('.scene-host');
  let press: { id: number; x: number; y: number } | null = null;
  const onDown = (e: PointerEvent) => { if (onGlobe(e)) press = { id: e.pointerId, x: e.clientX, y: e.clientY }; };
  const onMove = (e: PointerEvent) => {
    if (press?.id !== e.pointerId || Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_PX) return;
    press = null;
    learn('look');
  };
  const onUp = () => { press = null; };
  const onWheel = (e: WheelEvent) => { if (onGlobe(e)) learn('look'); };

  const listen: [string, (e: never) => void][] = [
    ['keydown', onKey], ['click', onClick], ['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['wheel', onWheel],
  ];
  // capture: the scene and the menus stop some of these on the way up
  for (const [type, fn] of listen) window.addEventListener(type, fn as EventListener, { capture: true, passive: true });

  const tick = () => {
    const now = Date.now(), dt = Math.min(now - last, 2 * TICK_MS); // a sleeping tab does not count
    last = now;
    const s = useStore.getState(), view = useView.getState(), w = useWorkspace.getState();
    const blocked = inTheWay();
    const compact = window.innerWidth <= COMPACT_W;
    const rec = s.selectedId ? s.entities.get(s.selectedId) : undefined;
    const selected = !!rec && !view.firstPerson;
    const free = compact ? [] : w.ws.front.filter((id) => placeOf(w.ws, id) === 'free' && (id !== 'selection' || !!rec));
    const unfolded = compact ? 0 : [...PANEL_IDS, ...s.floats.map((f) => `stream:${f.url}` as const)].filter((id) => {
      const p = placeOf(w.ws, id);
      if (p === 'closed' || (id === 'selection' && !rec)) return false;
      if (typeof p === 'object') return !w.ws.docks[p.dock].items[p.index].folded;
      return isStream(id) || !w.ws.free[id]?.folded;
    }).length;
    if (!blocked) {
      readyMs += dt;
      offLiveMs = s.clock.mode === 'live' ? 0 : offLiveMs + dt;
      crowdedMs = unfolded >= 3 ? crowdedMs + dt : 0;
    }
    const simNow = clock.now();
    useHints.getState().update({
      readyMs, offLiveMs, crowdedMs, selected, selections,
      enterFree: !handlesEnterItself(document.activeElement),
      nearGround: !!rec && (view.surface || (rec.provider?.type !== 'body' && surfaceBodyFor(rec, null) === 'EARTH')),
      floatingPanel: free.some((id) => !isStream(id)),
      floatingVideo: free.some(isStream),
      // near enough that its flag is on the timeline as it starts
      launchSoon: s.launches.some((l) => { const d = (liftoffMsOf(l) ?? -Infinity) - simNow; return d > 0 && d < SPAN_DEF / 2; }),
    }, { blocked, touch: touchOnly() });
  };
  const timer = setInterval(tick, TICK_MS);

  return () => {
    clearInterval(timer);
    unsubStore();
    unsubWorkspace();
    unsubView();
    for (const [type, fn] of listen) window.removeEventListener(type, fn as EventListener, { capture: true });
  };
}
