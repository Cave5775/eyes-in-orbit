import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DOCK_IDS, DOCK_LABEL, type DockId } from '../lib/workspace';
import { useDismiss, WindowShownContext } from './hooks';

/** What a window's title bar can do to the window (provided by ui/Workspace.tsx). */
export interface WindowActions {
  name: string;
  /** null: free */
  dock: DockId | null;
  folded: boolean;
  /** the compact layout has no docks and nothing to fold */
  compact: boolean;
  moveTo(dock: DockId): void;
  release(): void;
  fold(on: boolean): void;
  close(): void;
}
export const WindowContext = createContext<WindowActions | null>(null);

/**
 * The title bar of a window: the panel's own title and controls, then fold, move and close. Dragging it moves the window
 * (ui/Workspace.tsx listens on `.panel-head`); the Move menu does the same from the keyboard or by touch.
 */
export function PanelHead({ children }: { children: ReactNode }) {
  const win = useContext(WindowContext);
  return (
    <div className="panel-head">
      <div className="panel-head-main">{children}</div>
      {win && (
        <div className="win-tools">
          {!win.compact && <MoveMenu win={win} />}
          {!win.compact && (
            <button className="win-btn" onClick={() => win.fold(!win.folded)} aria-expanded={!win.folded} aria-label={`${win.folded ? 'Unfold' : 'Fold'} ${win.name}`} title={win.folded ? 'Unfold' : 'Fold to the title bar'}>
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d={win.folded ? 'M2.5 4.5 6 8l3.5-3.5' : 'M2.5 7.5 6 4l3.5 3.5'} fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
            </button>
          )}
          <button className="win-btn" onClick={win.close} aria-label={`Close ${win.name}`} title="Close">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.4" /></svg>
          </button>
        </div>
      )}
    </div>
  );
}

function MoveMenu({ win }: { win: WindowActions }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAt(null), []);
  useDismiss(!!at, menu, close, button);
  // the menu lies on the body: it must not outlive a window that is put away
  const shown = useContext(WindowShownContext);
  useEffect(() => { if (!shown) close(); }, [shown, close]);
  useLayoutEffect(() => { if (at) menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true }); }, [at]);

  const toggle = () => {
    const r = button.current!.getBoundingClientRect();
    setAt((v) => (v ? null : { x: Math.max(8, Math.min(r.right - 168, window.innerWidth - 176)), y: r.bottom + 176 > window.innerHeight ? r.top - 172 : r.bottom + 4 }));
  };
  const pick = (fn: () => void) => () => { close(); fn(); button.current?.focus({ preventScroll: true }); };
  const onKey = (e: KeyboardEvent) => {
    const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const n = items.indexOf(document.activeElement as HTMLButtonElement);
    const to = { ArrowDown: n + 1, ArrowUp: n - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    items.at(to % items.length)?.focus();
  };
  return (
    <>
      <button
        ref={button} className="win-btn" onPointerDown={(e) => { if (at) e.stopPropagation(); }} onClick={toggle}
        aria-haspopup="menu" aria-expanded={!!at} aria-label={`Move ${win.name}`} title="Move this window (or drag its title bar)">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="currentColor"><circle cx="4" cy="2.5" r="1" /><circle cx="8" cy="2.5" r="1" /><circle cx="4" cy="6" r="1" /><circle cx="8" cy="6" r="1" /><circle cx="4" cy="9.5" r="1" /><circle cx="8" cy="9.5" r="1" /></svg>
      </button>
      {at && createPortal(
        <div ref={menu} className="popover move-menu" role="menu" aria-label={`Move ${win.name}`} style={{ left: at.x, top: at.y }} onKeyDown={onKey}>
          {DOCK_IDS.map((d) => (
            <button key={d} role="menuitem" className="move-row" disabled={win.dock === d} onClick={pick(() => win.moveTo(d))}>
              <DockGlyph dock={d} />Dock {DOCK_LABEL[d].toLowerCase()}
            </button>
          ))}
          <button role="menuitem" className="move-row" disabled={win.dock === null} onClick={pick(win.release)}><DockGlyph dock={null} />Float</button>
        </div>, document.body)}
    </>
  );
}

function DockGlyph({ dock }: { dock: DockId | null }) {
  const r = dock === 'left' ? [1, 1, 5, 10] : dock === 'right' ? [10, 1, 5, 10] : dock === 'bottom' ? [1, 7, 14, 4] : [5, 3, 7, 5];
  return (
    <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
      <rect x="0.5" y="0.5" width="15" height="11" rx="1.5" fill="none" stroke="currentColor" opacity="0.5" />
      <rect x={r[0]} y={r[1]} width={r[2]} height={r[3]} fill="currentColor" />
    </svg>
  );
}
