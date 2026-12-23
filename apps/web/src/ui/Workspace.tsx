import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { ASPECT_H, ASPECT_W, FLOAT_HEAD_PX, resizeRect, shownRect, viewportNow, type FloatWindow } from '../lib/floating';
import {
  COMPACT_W, DOCK_SPEC, HEAD_H, PANELS, PANEL_IDS, RAIL_H, TIME_H, TOP_H, clampFree, clearOf, dockWindow, dropTarget, freeWindow, isStream, keepsContent, liftedSize, placeOf, removeWindow, setDockSize, setFolded, setShare,
  solve, streamId, streamUrl, toFront, topHeight, unfoldsOnDock, withoutStreams, type DockId, type DropTarget, type PanelId, type Rect, type SolveContext, type Split, type StreamId, type Viewport, type WinId, type Workspace as Ws,
} from '../lib/workspace';
import { usePanels } from '../state/panels';
import { useStore } from '../state/store';
import { openPanels, useWorkspace } from '../state/workspace';
import { DetailPanel } from './DetailPanel';
import { EntityBrowser } from './EntityBrowser';
import { WindowShownContext } from './hooks';
import { LaunchBoard } from './LaunchBoard';
import { ObservatoryPanel } from './ObservatoryPanel';
import { PanelHead, WindowContext, type WindowActions } from './PanelHead';
import { StreamFrame } from './StreamFrame';

/** One element per panel for the life of the page, so a moving window never re-renders what is in it. */
const PANEL_VIEW: Record<PanelId, ReactNode> = {
  objects: <EntityBrowser />, selection: <DetailPanel />, launches: <LaunchBoard />, observatories: <ObservatoryPanel />,
};

interface Frame { rect: Rect; dock: DockId | null; folded: boolean; z: number }
interface Drag { id: WinId; rect: Rect; target: DropTarget | null }

const LEAVE_MS = 220;
/** controls in a title bar: a press on one of them is not a drag of the window */
const HEAD_CONTROLS = 'select, button, input, a';
/** the free windows start here; a dragged one is above them all */
const Z_FREE = 10, Z_DRAG = 38;

const emptyDocks = (ws: Ws): Ws => {
  const keep = (d: DockId) => ({ ...ws.docks[d], items: ws.docks[d].items.filter((i) => isStream(i.id)) });
  return { docks: { left: keep('left'), right: keep('right'), bottom: keep('bottom') }, free: {}, front: ws.front.filter(isStream) };
};

/**
 * Every panel and stream window, laid over the scene. All of them are absolutely placed siblings that keep their place in the
 * document, whatever dock they are in: moving one is a change of its rectangle, so it glides there, and a stream never reloads.
 */
export function Workspace() {
  const stored = useWorkspace((s) => s.ws);
  const clear = useWorkspace((s) => s.clear);
  const sheet = useWorkspace((s) => s.sheet);
  const makeWay = useWorkspace((s) => s.makeWay);
  const update = useWorkspace((s) => s.update);
  const floats = useStore((s) => s.floats);
  const selectedId = useStore((s) => s.selectedId);
  const selectionEmpty = useStore((s) => !s.selectedId || !s.entities.has(s.selectedId));
  const headlines = useStore((s) => s.news.length > 0);
  const ticker = usePanels((s) => s.visible.ticker) && headlines;
  const [size, setSize] = useState<Viewport>(viewportNow);
  const vp = useMemo<Viewport>(() => ({ ...size, top: topHeight(size.w, ticker) }), [size, ticker]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [sizing, setSizing] = useState(false);

  useEffect(() => {
    const onResize = () => setSize(viewportNow());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const compact = vp.w <= COMPACT_W;
  const ws = useMemo(() => (clear ? emptyDocks(stored) : stored), [stored, clear]);
  const ctx = useMemo<SolveContext>(() => ({ streams: new Set(floats.map((f) => streamId(f.url))), selectionEmpty }), [floats, selectionEmpty]);
  const solved = useMemo(() => solve(ws, vp, ctx), [ws, vp, ctx]);
  // while a window is dragged the others already show where they would go; the globe waits for the drop
  const preview = useMemo(() => {
    if (!drag) return null;
    const rest = removeWindow(ws, drag.id);
    return solve(drag.target ? dockWindow(rest, drag.id, drag.target.dock, drag.target.before) : rest, vp, ctx);
  }, [drag, ws, vp, ctx]);
  const view = preview ?? solved;

  const streamRect = (f: FloatWindow): Rect => {
    const r = clampFree({ ...shownRect(f, vp), h: (f.minimized ? 0 : Math.round((f.w * ASPECT_H) / ASPECT_W)) + HEAD_H }, vp);
    return { ...r, h: f.minimized ? HEAD_H : Math.round((r.w * ASPECT_H) / ASPECT_W) + HEAD_H };
  };
  const frameOf = (id: WinId): Frame | null => {
    if (drag?.id === id) return { rect: drag.rect, dock: null, folded: false, z: Z_DRAG };
    const d = view.docked.get(id);
    if (d) return { rect: d, dock: d.dock, folded: d.folded, z: 1 };
    if (compact && !isStream(id)) {
      if (id !== sheet || clear) return null;
      const h = Math.round(Math.min(vp.h * 0.46, vp.h - (vp.top ?? TOP_H) - TIME_H - RAIL_H - 120));
      return { rect: { x: 0, y: vp.h - TIME_H - RAIL_H - h, w: vp.w, h }, dock: 'bottom', folded: false, z: 1 };
    }
    const z = Z_FREE + ws.front.indexOf(id);
    if (isStream(id)) {
      const f = floats.find((s) => s.url === streamUrl(id));
      return f && (compact || placeOf(ws, id) === 'free') ? { rect: streamRect(f), dock: null, folded: !!f.minimized, z } : null;
    }
    const r = ws.free[id];
    if (!r || (id === 'selection' && selectionEmpty)) return null;
    return { rect: clampFree({ ...r, h: r.folded ? HEAD_H : r.h }, vp), dock: null, folded: !!r.folded, z };
  };

  const streams = floats.map((f) => streamId(f.url)).sort(); // a stable order: moving an iframe in the document reloads it
  const frames = new Map<WinId, Frame>();
  for (const id of [...PANEL_IDS, ...streams]) {
    const f = frameOf(id);
    if (f) frames.set(id, f);
  }

  // the room left for the scene's own controls, and for the globe
  const sheetTop = compact && sheet ? frames.get(sheet)?.rect.y : undefined;
  const open: Rect = sheetTop !== undefined ? { ...solved.open, h: sheetTop - solved.open.y } : solved.open;
  const stage = makeWay ? clearOf(open, [...frames].filter(([id, f]) => f.dock === null && !f.folded && drag?.id !== id).map(([, f]) => f.rect)) : open;
  useLayoutEffect(() => { if (!drag) useWorkspace.getState().setOpen(open, stage); });

  // narrow windows show one panel at a time: a new selection brings its panel up
  useEffect(() => { if (compact && selectedId) useWorkspace.getState().setSheet('selection'); }, [compact, selectedId]);

  // ------------------------------------------------------------------ gestures: followed on the window, so an iframe under the pointer cannot swallow the moves
  const now = useRef({ ws, vp, ctx, frames, floats });
  now.current = { ws, vp, ctx, frames, floats };
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const follow = (e: PointerEvent, cls: string, move: (m: globalThis.PointerEvent) => void, end: (cancelled: boolean) => void) => {
    stop.current?.();
    const id = e.pointerId;
    const onMove = (m: globalThis.PointerEvent) => { if (m.pointerId === id) move(m); };
    const onUp = (m: globalThis.PointerEvent) => { if (m.pointerId === id) finish(m.type === 'pointercancel'); };
    const onKey = (k: globalThis.KeyboardEvent) => { if (k.key === 'Escape') { k.stopPropagation(); finish(true); } };
    const finish = (cancelled: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('keydown', onKey, true);
      document.body.classList.remove('gesture', cls);
      stop.current = null;
      end(cancelled);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('keydown', onKey, true);
    document.body.classList.add('gesture', cls);
    stop.current = () => finish(true);
  };

  const raise = (id: WinId) => {
    update((w) => toFront(w, id));
    if (isStream(id)) useStore.getState().focusFloat(streamUrl(id));
  };
  /** put a free window at `rect`; streams keep theirs in the main store */
  const settle = (id: WinId, rect: Rect) => {
    if (isStream(id)) {
      useStore.getState().setFloatRect(streamUrl(id), rect);
      update((w) => (placeOf(w, id) === 'free' ? toFront(w, id) : freeWindow(w, id)));
    } else update((w) => (placeOf(w, id) === 'free' ? toFront({ ...w, free: { ...w.free, [id]: { ...w.free[id]!, ...rect, h: w.free[id]!.folded ? w.free[id]!.h : rect.h } } }, id) : freeWindow(w, id, rect)));
  };
  const lifted = (id: WinId, from: Frame, vpNow: Viewport) => liftedSize(id, from, vpNow, isStream(id) ? now.current.floats.find((f) => f.url === streamUrl(id))?.w : undefined);

  const startMove = (id: WinId, e: PointerEvent) => {
    if (e.button !== 0 || compact && !isStream(id)) return;
    const from = now.current.frames.get(id);
    if (!from) return;
    const sx = e.clientX, sy = e.clientY;
    let cur: Drag | null = null;
    const size = lifted(id, from, vp);
    const gx = Math.min(sx - from.rect.x, size.w - 90), gy = sy - from.rect.y;
    follow(e, 'gesture-move', (m) => {
      if (!cur && Math.hypot(m.clientX - sx, m.clientY - sy) < 5) return;
      const { ws: w, vp: v, ctx: c } = now.current;
      const rest = solve(removeWindow(w, id), v, c);
      const target = m.shiftKey ? null : dropTarget(rest, v, m.clientX, m.clientY, from.dock === null);
      cur = { id, rect: clampFree({ x: m.clientX - gx, y: m.clientY - gy, ...size }, v), target };
      setDrag(cur);
    }, (cancelled) => {
      setDrag(null);
      if (cancelled || !cur) return;
      const { target, rect } = cur;
      if (target) {
        if (unfoldsOnDock(id, from)) useStore.getState().toggleFloatMinimized(streamUrl(id as StreamId));
        update((w) => dockWindow(w, id, target.dock, target.before));
      } else settle(id, rect);
    });
  };
  const startSize = (id: WinId, e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const from = now.current.frames.get(id)!.rect;
    const sx = e.clientX, sy = e.clientY;
    raise(id);
    setSizing(true);
    follow(e, 'gesture-size', (m) => {
      const dx = m.clientX - sx, dy = m.clientY - sy, v = now.current.vp;
      if (isStream(id)) useStore.getState().setFloatRect(streamUrl(id), resizeRect(from, dx, dy, { w: v.w, h: v.h - TIME_H - (v.top ?? TOP_H) + FLOAT_HEAD_PX }));
      else settle(id, { x: from.x, y: from.y, w: Math.max(PANELS[id].min.w, Math.min(from.w + dx, v.w - from.x)), h: Math.max(PANELS[id].min.h, Math.min(from.h + dy, v.h - TIME_H - from.y)) });
    }, () => setSizing(false));
  };
  const startSplit = (s: Split, e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const w0 = useWorkspace.getState().ws;
    const x0 = e.clientX, y0 = e.clientY;
    const { size0, lengths } = splitStart(s);
    setSizing(true);
    follow(e, (s.kind === 'dock') === (s.dock === 'bottom') ? 'gesture-row' : 'gesture-col', (m) => {
      applySplit(s, w0, size0, lengths, (s.kind === 'dock') === (s.dock === 'bottom') ? m.clientY - y0 : m.clientX - x0);
    }, () => setSizing(false));
  };
  const splitStart = (s: Split) => {
    const lengths = new Map<WinId, number>();
    let size0 = ws.docks[s.dock].size;
    for (const [id, r] of solved.docked) if (r.dock === s.dock) {
      lengths.set(id, s.dock === 'bottom' ? r.w : r.h);
      if (!r.folded) size0 = s.dock === 'bottom' ? r.h : r.w;
    }
    return { size0, lengths };
  };
  const applySplit = (s: Split, from: Ws, size0: number, lengths: ReadonlyMap<WinId, number>, delta: number) => {
    update(() => (s.kind === 'dock' ? setDockSize(from, s.dock, size0 + (s.dock === 'left' ? delta : -delta)) : setShare(from, s.dock, lengths, s.a!, s.b!, delta)));
  };
  const stepSplit = (s: Split, delta: number) => { const { size0, lengths } = splitStart(s); applySplit(s, useWorkspace.getState().ws, size0, lengths, delta); };
  const resetSplit = (s: Split) => update((w) => (s.kind === 'dock' ? setDockSize(w, s.dock, DOCK_SPEC[s.dock].def)
    : { ...w, docks: { ...w.docks, [s.dock]: { ...w.docks[s.dock], items: w.docks[s.dock].items.map((i) => ({ ...i, weight: 1 })) } } }));

  const actions = (id: WinId, f: Frame, name: string): WindowActions => ({
    name, dock: f.dock, folded: f.folded, compact: compact && !isStream(id),
    moveTo: (dock) => {
      if (unfoldsOnDock(id, f)) useStore.getState().toggleFloatMinimized(streamUrl(id as StreamId));
      update((w) => dockWindow(w, id, dock));
    },
    release: () => {
      const size = lifted(id, f, vp);
      settle(id, clampFree({ x: open.x + 24, y: open.y + 56, ...size }, vp));
    },
    fold: (on) => {
      if (isStream(id) && f.dock === null) useStore.getState().toggleFloatMinimized(streamUrl(id));
      else update((w) => setFolded(w, id, on));
    },
    close: () => {
      if (isStream(id)) useStore.getState().closeFloat(streamUrl(id));
      else if (compact) useWorkspace.getState().setSheet(null);
      else if (id === 'selection') useStore.getState().selectObject(null); // it opens again with the next selection
      else update((w) => removeWindow(w, id));
    },
  });

  const ghost = drag?.target ? preview?.docked.get(drag.id) : undefined;
  const win = (id: WinId, name: string, children: ReactNode) => {
    const f = frames.get(id) ?? null;
    return (
      <Win
        key={id} id={id} name={name} frame={f} dragging={drag?.id === id} actions={f ? actions(id, f, name) : null}
        keep={isStream(id) || keepsContent(stored, id, { compact, sheet, selectionEmpty })}
        onMove={(e) => startMove(id, e)} onSize={(e) => startSize(id, e)} onRaise={() => { if (f?.dock === null && !drag) raise(id); }}>
        {children}
      </Win>
    );
  };
  return (
    <>
      <div className={sizing ? 'wins sizing' : 'wins'}>
        {ghost && <div className="drop-ghost" style={box(ghost)} />}
        {PANEL_IDS.map((id) => win(id, PANELS[id].label, PANEL_VIEW[id]))}
        {streams.map((id: StreamId) => {
          const f = floats.find((s) => s.url === streamUrl(id))!;
          return win(id, f.title, <StreamWindow url={f.url} title={f.title} />);
        })}
        {!drag && !compact && solved.splits.map((s) => <Splitter key={s.key} split={s} ws={ws} onDown={(e) => startSplit(s, e)} onStep={(d) => stepSplit(s, d)} onReset={() => resetSplit(s)} />)}
      </div>
      {compact && <Rail sheet={sheet} ws={ws} selectionEmpty={selectionEmpty} />}
    </>
  );
}

const box = (r: Rect): CSSProperties => ({ transform: `translate(${r.x}px, ${r.y}px)`, width: r.w, height: r.h });

const StreamWindow = memo(function StreamWindow({ url, title }: { url: string; title: string }) {
  return (
    <section className="panel stream-win">
      <PanelHead><span className="detail-name stream-name" title={title}>{title}</span></PanelHead>
      <div className="stream-body"><StreamFrame url={url} className="float-frame" /></div>
    </section>
  );
});

interface WinProps {
  id: WinId; name: string; frame: Frame | null; dragging: boolean; actions: WindowActions | null; children: ReactNode;
  /** off the screen but not closed: the content stays mounted, hidden (lib/workspace.ts keepsContent) */
  keep: boolean;
  onMove(e: PointerEvent): void; onSize(e: PointerEvent): void; onRaise(): void;
}

/**
 * One window. Off the screen it stays for the length of its exit; then a closed one is unmounted, and one that is only put away
 * or behind another stays hidden where it was in the document, out of reach (not seen, focused or read out). A folded one keeps
 * its content mounted (a stream keeps playing) but out of reach too.
 */
function Win({ id, name, frame, dragging, actions, keep, children, onMove, onSize, onRaise }: WinProps) {
  const last = useRef<{ frame: Frame; actions: WindowActions } | null>(null);
  const [, redraw] = useState(0);
  if (frame && actions) last.current = { frame, actions };
  /** the exit animation is over */
  const [left, setLeft] = useState(false);
  const there = !!frame;
  useEffect(() => {
    if (there) { setLeft(false); return; }
    if (!last.current) return;
    const t = setTimeout(() => {
      if (!keep) last.current = null;
      setLeft(true);
      redraw((n) => n + 1);
    }, LEAVE_MS);
    return () => clearTimeout(t);
  }, [there, keep]);
  const body = useRef<HTMLDivElement>(null);
  const shown = last.current;
  const folded = !!shown?.frame.folded;
  useLayoutEffect(() => {
    const win = body.current;
    if (win) {
      win.toggleAttribute('inert', !there);
      if (!there && win.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    }
    const el = body.current?.querySelector<HTMLElement>('.panel');
    if (el) for (const c of el.children) if (!c.classList.contains('panel-head')) c.toggleAttribute('inert', folded);
  });
  if (!shown) return null;
  const f = shown.frame;
  return (
    <div
      ref={body} className={`win${dragging ? ' dragging' : ''}${frame ? '' : left ? ' leaving away' : ' leaving'}${f.folded ? ' folded' : ''}`} data-win={id} data-dock={f.dock ?? 'free'}
      role="region" aria-label={name} style={{ ...box(f.rect), zIndex: f.z }}
      onPointerDownCapture={onRaise}
      onPointerDown={(e) => {
        const t = e.target as HTMLElement;
        if (t.closest('.panel-head') && !t.closest(HEAD_CONTROLS)) onMove(e);
      }}
      onDoubleClick={(e) => {
        const t = e.target as HTMLElement;
        if (t.closest('.panel-head') && !t.closest(HEAD_CONTROLS)) shown.actions.fold(!f.folded);
      }}>
      <div className="win-in">
        <WindowShownContext.Provider value={there}>
          <WindowContext.Provider value={shown.actions}>{children}</WindowContext.Provider>
        </WindowShownContext.Provider>
      </div>
      {f.dock === null && !f.folded && <div className="win-grip" onPointerDown={onSize} title="Drag to resize" />}
    </div>
  );
}

function Splitter({ split: s, ws, onDown, onStep, onReset }: { split: Split; ws: Ws; onDown(e: PointerEvent): void; onStep(delta: number): void; onReset(): void }) {
  const row = (s.kind === 'dock') === (s.dock === 'bottom');
  const spec = DOCK_SPEC[s.dock];
  const label = s.kind === 'dock' ? `Resize the ${s.dock} dock` : `Resize ${PANELS[s.a as PanelId].label} and ${PANELS[s.b as PanelId].label}`;
  const onKey = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 64 : 16;
    const d = row ? { ArrowUp: -step, ArrowDown: step }[e.key] : { ArrowLeft: -step, ArrowRight: step }[e.key];
    if (d !== undefined) onStep(d);
    else if (e.key === 'Enter') onReset();
    else return;
    e.preventDefault();
  };
  return (
    <div
      className={row ? 'splitter row' : 'splitter col'} role="separator" tabIndex={0} aria-orientation={row ? 'horizontal' : 'vertical'} aria-label={label}
      {...(s.kind === 'dock' ? { 'aria-valuenow': Math.round(ws.docks[s.dock].size), 'aria-valuemin': spec.min, 'aria-valuemax': spec.max } : {})}
      title={`${label} (drag or arrow keys, double-click to reset)`} style={box(s.rect)} onPointerDown={onDown} onDoubleClick={onReset} onKeyDown={onKey}
    />
  );
}

/** Narrow windows: the panels as a row of buttons above the time bar, one open at a time. */
function Rail({ sheet, ws, selectionEmpty }: { sheet: PanelId | null; ws: Ws; selectionEmpty: boolean }) {
  const ids = openPanels(withoutStreams(ws));
  return (
    <nav className="rail" aria-label="Panels">
      {PANEL_IDS.filter((id) => ids.includes(id) || id === sheet).map((id) => (
        <button key={id} className={id === sheet ? 'key on' : 'key'} aria-pressed={id === sheet} disabled={id === 'selection' && selectionEmpty} onClick={() => useWorkspace.getState().setSheet(id === sheet ? null : id)}>
          {PANELS[id].label}
        </button>
      ))}
    </nav>
  );
}
