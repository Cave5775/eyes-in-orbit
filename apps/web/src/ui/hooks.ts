import { createContext, useContext, useEffect, useState, type RefObject } from 'react';
import { clock } from '../state/runtime';

/** False inside a window that is put away or behind another (ui/Workspace.tsx): its content stays, its timers rest. */
export const WindowShownContext = createContext(true);

/** Simulation time (ms), refreshed on an interval; independent of scene frames. */
export function useSimNow(intervalMs: number): number {
  const [t, setT] = useState(() => clock.now());
  const shown = useContext(WindowShownContext);
  useEffect(() => {
    if (!shown) return;
    setT(clock.now());
    const id = setInterval(() => setT(clock.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, shown]);
  return t;
}

export function useWallNow(intervalMs: number): number {
  const [t, setT] = useState(() => Date.now());
  const shown = useContext(WindowShownContext);
  useEffect(() => {
    if (!shown) return;
    setT(Date.now());
    const id = setInterval(() => setT(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, shown]);
  return t;
}

export function useMediaQuery(query: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const list = matchMedia(query);
    const read = () => setOn(list.matches);
    read();
    list.addEventListener('change', read);
    return () => list.removeEventListener('change', read);
  }, [query]);
  return on;
}

/**
 * Close a popup on an outside click and on Esc (ViewMenu pattern): `root` is the element that counts as inside, `onClose`
 * runs for either. Esc is handled in the capture phase and stopped, so the app-wide Esc (back to the Earth view) does not also fire.
 */
export function useDismiss(open: boolean, root: RefObject<HTMLElement>, onClose: () => void, returnFocus?: RefObject<HTMLElement>): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node | null)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
      returnFocus?.current?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, root, onClose, returnFocus]);
}
