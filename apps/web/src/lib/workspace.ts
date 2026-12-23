/**
 * The workspace: where every panel and stream window sits. Pure geometry and state rules, no DOM access except the injected storage.
 *
 * The 3D view fills the window; panels lie over it. A window is docked (in the left, right or bottom dock, where the windows of a
 * dock share its length), free (anywhere, on top) or closed. `solve` turns a workspace into one rectangle per window plus the part
 * of the scene they leave open, so the whole layout is one function of plain data: a drag previews its drop by solving the
 * workspace it would produce, a preset is just another workspace, and its thumbnail is the same function on a small screen.
 */

export type PanelId = 'objects' | 'selection' | 'launches' | 'observatories';
export type StreamId = `stream:${string}`;
export type WinId = PanelId | StreamId;
export type DockId = 'left' | 'right' | 'bottom';

export interface Rect { x: number; y: number; w: number; h: number }
export interface Viewport { w: number; h: number; /** where the workspace starts: the top bar, and the headline row when there is one (`topHeight`) */ top?: number }

export interface DockItem {
  id: WinId;
  /** share of the dock's length among the unfolded panels; streams take their 16:9 length instead */
  weight: number;
  /** only the title bar shows */
  folded?: boolean;
}
export interface Dock {
  /** width (left, right) or height (bottom), px */
  size: number;
  items: DockItem[];
}
export interface FreePanel extends Rect { folded?: boolean }

export interface Workspace {
  docks: Record<DockId, Dock>;
  /** free panels by id; a free stream window keeps its place in the main store (lib/floating.ts) */
  free: Partial<Record<PanelId, FreePanel>>;
  /** stacking of the free windows, last in front */
  front: WinId[];
}

export const PANELS: Record<PanelId, { label: string; hint: string; home: DockId; min: { w: number; h: number }; free: { w: number; h: number } }> = {
  objects: { label: 'Objects', hint: 'Search, categories and the tree of everything in view', home: 'left', min: { w: 240, h: 200 }, free: { w: 320, h: 460 } },
  selection: { label: 'Selection', hint: 'Opens when you select something', home: 'right', min: { w: 260, h: 200 }, free: { w: 372, h: 480 } },
  launches: { label: 'Launches', hint: 'Upcoming launches with countdowns', home: 'bottom', min: { w: 260, h: 130 }, free: { w: 520, h: 190 } },
  observatories: { label: 'Observatories', hint: 'Telescopes and sites, with a Sky view from their position', home: 'left', min: { w: 260, h: 130 }, free: { w: 440, h: 320 } },
};
export const PANEL_IDS = Object.keys(PANELS) as PanelId[];
export const DOCK_IDS: readonly DockId[] = ['left', 'right', 'bottom'];
export const DOCK_LABEL: Record<DockId, string> = { left: 'Left', right: 'Right', bottom: 'Bottom' };

export const DOCK_SPEC: Record<DockId, { def: number; min: number; max: number }> = {
  left: { def: 300, min: 240, max: 720 },
  right: { def: 372, min: 260, max: 860 },
  bottom: { def: 178, min: 130, max: 640 },
};

/** The bars above and below the workspace, px (the same values as --top-h and --time-h in styles.css). */
export const TOP_H = 44;
export const TIME_H = 58;
/** The headlines' own row under the top bar, px (--ticker-h). Only between the two widths: wider, they fit inside the bar; on a phone there are none. */
export const TICKER_H = 24;
export const PHONE_W = 560;
export const TICKER_INLINE_ABOVE = 1100;
export const topHeight = (w: number, headlines: boolean): number => TOP_H + (headlines && w > PHONE_W && w <= TICKER_INLINE_ABOVE ? TICKER_H : 0);
const topOf = (vp: Viewport): number => vp.top ?? TOP_H;
/** Gap between windows and round the docks, px. */
export const GUT = 8;
/** Title bar of a window, px. */
export const HEAD_H = 36;
/** Width of a folded window in the bottom dock, px. */
export const FOLD_W = 190;
/** What the side docks leave for the globe at least, px. */
export const MIN_OPEN_W = 300;
export const MIN_OPEN_H = 180;
/** At or below this width there are no docks: one panel at a time in a sheet over the lower part of the scene. */
export const COMPACT_W = 820;
/** The row of panel buttons of the compact layout, px. */
export const RAIL_H = 44;
/** A drop this close to a side that has no dock yet makes one, px. */
export const EDGE_PX = 44;

export const streamId = (url: string): StreamId => `stream:${url}`;
export const isStream = (id: WinId): id is StreamId => id.startsWith('stream:');
export const streamUrl = (id: StreamId): string => id.slice('stream:'.length);
export const isPanelId = (id: string): id is PanelId => (PANEL_IDS as readonly string[]).includes(id);

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(lo, hi), Math.max(lo, v));

// ------------------------------------------------------------------ presets

const dock = (id: DockId, items: [WinId, number?, boolean?][] = [], size = DOCK_SPEC[id].def): Dock => ({
  size, items: items.map(([w, weight = 1, folded]) => ({ id: w, weight, ...(folded ? { folded: true } : {}) })),
});

export type PresetId = 'explore' | 'launch' | 'observe' | 'watch' | 'globe';
export const PRESETS: { id: PresetId; label: string; hint: string; make(streams: readonly StreamId[]): Workspace }[] = [
  {
    id: 'explore', label: 'Explore', hint: 'Browse and search, launches along the bottom',
    make: () => ({ docks: { left: dock('left', [['objects', 3], ['observatories', 1, true]]), right: dock('right', [['selection']]), bottom: dock('bottom', [['launches']]) }, free: {}, front: [] }),
  },
  {
    id: 'launch', label: 'Launch day', hint: 'The launch list down the left, the flight on the right',
    make: () => ({ docks: { left: dock('left', [['launches']], 320), right: dock('right', [['selection']], 440), bottom: dock('bottom') }, free: {}, front: [] }),
  },
  {
    id: 'observe', label: 'Observatory', hint: 'Telescopes and sites beside the sky',
    make: () => ({ docks: { left: dock('left', [['observatories', 1], ['objects', 1]], 340), right: dock('right', [['selection']]), bottom: dock('bottom') }, free: {}, front: [] }),
  },
  {
    id: 'watch', label: 'Watch', hint: 'Open streams stacked on the right, the globe beside them',
    make: (streams) => ({
      docks: { left: dock('left'), right: dock('right', [...streams.map((s): [WinId] => [s]), ['selection']], 520), bottom: dock('bottom', [['launches']]) }, free: {}, front: [],
    }),
  },
  { id: 'globe', label: 'Globe only', hint: 'No panels', make: () => ({ docks: { left: dock('left'), right: dock('right'), bottom: dock('bottom') }, free: {}, front: [] }) },
];

export const defaultWorkspace = (): Workspace => PRESETS[0].make([]);

// ------------------------------------------------------------------ changes (each returns a new workspace)

export type Place = { dock: DockId; index: number } | 'free' | 'closed';

export function placeOf(ws: Workspace, id: WinId): Place {
  for (const d of DOCK_IDS) {
    const index = ws.docks[d].items.findIndex((i) => i.id === id);
    if (index >= 0) return { dock: d, index };
  }
  if (isStream(id)) return ws.front.includes(id) ? 'free' : 'closed';
  return ws.free[id] ? 'free' : 'closed';
}

export function removeWindow(ws: Workspace, id: WinId): Workspace {
  const docks = { ...ws.docks };
  for (const d of DOCK_IDS) if (docks[d].items.some((i) => i.id === id)) docks[d] = { ...docks[d], items: docks[d].items.filter((i) => i.id !== id) };
  const free = { ...ws.free };
  if (!isStream(id)) delete free[id];
  return { docks, free, front: ws.front.filter((f) => f !== id) };
}

/** Put a window into a dock: before another window of it, at an index (counted without the window itself), or at the end. It takes an average share of the dock's length. */
export function dockWindow(ws: Workspace, id: WinId, to: DockId, at: WinId | number | null = null): Workspace {
  const base = removeWindow(ws, id);
  const d = base.docks[to];
  const open = d.items.filter((i) => !i.folded && !isStream(i.id));
  const weight = open.length ? open.reduce((s, i) => s + i.weight, 0) / open.length : 1;
  const items = [...d.items];
  const n = typeof at === 'string' ? items.findIndex((i) => i.id === at) : at ?? -1;
  items.splice(n < 0 ? items.length : Math.min(n, items.length), 0, { id, weight });
  // a dock made for a picture starts big enough to watch it
  const size = d.items.length === 0 && isStream(id) ? Math.max(d.size, to === 'bottom' ? 250 : 420) : d.size;
  return { ...base, docks: { ...base.docks, [to]: { size, items } } };
}

/** Take a window out of the docks and leave it free; a panel lies at `rect`, a stream where the main store has it. */
export function freeWindow(ws: Workspace, id: WinId, rect?: FreePanel): Workspace {
  const base = removeWindow(ws, id);
  const free = isStream(id) ? base.free : { ...base.free, [id]: rect ?? { x: 120, y: 120, ...PANELS[id].free } };
  return { ...base, free, front: [...base.front, id] };
}

export function toFront(ws: Workspace, id: WinId): Workspace {
  return ws.front.at(-1) === id || !ws.front.includes(id) ? ws : { ...ws, front: [...ws.front.filter((f) => f !== id), id] };
}

/**
 * Whether a panel that is off the screen keeps its content (search text, open branches, scroll position, tab, a playing video):
 * it does while it is only put away (Z) or behind another panel in the sheet of a narrow window, not once it is closed. A
 * selection with nothing selected is closed.
 */
export function keepsContent(ws: Workspace, id: PanelId, now: { compact: boolean; sheet: PanelId | null; selectionEmpty: boolean }): boolean {
  if (id === 'selection' && now.selectionEmpty) return false;
  return placeOf(ws, id) !== 'closed' || (now.compact && now.sheet === id);
}

/** A stream window folded to its title bar while free is minimised in the main store, and docking it restores it; a folded docked one is only folded here. */
export const unfoldsOnDock = (id: WinId, from: { dock: DockId | null; folded: boolean }): boolean => isStream(id) && from.folded && from.dock === null;

/** Open a closed panel in its home dock. */
export function openPanel(ws: Workspace, id: PanelId): Workspace {
  return placeOf(ws, id) === 'closed' ? dockWindow(ws, id, PANELS[id].home) : ws;
}

export function setFolded(ws: Workspace, id: WinId, folded: boolean): Workspace {
  const p = placeOf(ws, id);
  if (p === 'closed') return ws;
  if (p === 'free') {
    if (isStream(id)) return ws;
    const { folded: _was, ...rect } = ws.free[id]!;
    return { ...ws, free: { ...ws.free, [id]: folded ? { ...rect, folded: true } : rect } };
  }
  const d = ws.docks[p.dock];
  const items = d.items.map(({ folded: was, ...i }) => (i.id === id ? folded : was) ? { ...i, folded: true } : i);
  return { ...ws, docks: { ...ws.docks, [p.dock]: { ...d, items } } };
}

export function setDockSize(ws: Workspace, id: DockId, px: number): Workspace {
  const s = DOCK_SPEC[id];
  const size = Math.round(clamp(Number.isFinite(px) ? px : s.def, s.min, s.max));
  return size === ws.docks[id].size ? ws : { ...ws, docks: { ...ws.docks, [id]: { ...ws.docks[id], size } } };
}

/** Move the border between two neighbours of a dock: `lengths` are what every item has now, `a` and `b` the two that change. */
export function setShare(ws: Workspace, id: DockId, lengths: ReadonlyMap<WinId, number>, a: WinId, b: WinId, delta: number): Workspace {
  const min = (w: WinId) => (isStream(w) ? 80 : id === 'bottom' ? PANELS[w].min.w : Math.min(PANELS[w].min.h, 120));
  const la = lengths.get(a) ?? 0, lb = lengths.get(b) ?? 0;
  const d = Math.round(clamp(delta, Math.min(0, min(a) - la), Math.max(0, lb - min(b))));
  // only the two neighbours change, and they keep their combined weight: pixel weights for the visible ones would leave a folded
  // or empty panel a sliver of the dock when it comes back
  const both = ws.docks[id].items.reduce((s, i) => (i.id === a || i.id === b ? s + i.weight : s), 0);
  const items = ws.docks[id].items.map((i) => {
    if ((i.id !== a && i.id !== b) || i.folded || isStream(i.id) || la + lb <= 0) return i;
    return { ...i, weight: (both * (i.id === a ? la + d : lb - d)) / (la + lb) };
  });
  return { ...ws, docks: { ...ws.docks, [id]: { ...ws.docks[id], items } } };
}

// ------------------------------------------------------------------ solving

export interface SolveContext {
  /** open streams; a docked stream that is not among them takes no room */
  streams: ReadonlySet<StreamId>;
  /** the selection panel has nothing to show: a docked one steps aside */
  selectionEmpty: boolean;
}
export interface Split {
  key: string;
  rect: Rect;
  /** the border of a dock, or the one between two of its windows */
  kind: 'dock' | 'share';
  dock: DockId;
  a?: WinId;
  b?: WinId;
}
export interface Solved {
  /** docked windows */
  docked: Map<WinId, Rect & { dock: DockId; folded: boolean }>;
  /** what the docks and bars leave of the scene */
  open: Rect;
  splits: Split[];
}

const present = (i: DockItem, ctx: SolveContext) => (isStream(i.id) ? ctx.streams.has(i.id) : i.id !== 'selection' || !ctx.selectionEmpty);

interface Part { fixed?: number; rigid?: boolean; weight: number; min: number }
/** Lengths of the parts of a dock: rigid ones first, then fixed ones (scaled down when they do not fit), the rest by weight, none under its minimum while there is room. */
export function splitLength(total: number, parts: readonly Part[]): number[] {
  const avail = Math.max(0, total - GUT * Math.max(0, parts.length - 1));
  const sum = (f: (p: Part) => number) => parts.reduce((s, p) => s + f(p), 0);
  const rigid = sum((p) => (p.rigid ? p.fixed! : 0));
  const wanted = sum((p) => (!p.rigid && p.fixed !== undefined ? p.fixed : 0));
  const flex = parts.filter((p) => p.fixed === undefined);
  const flexMin = flex.reduce((s, p) => s + p.min, 0);
  const k = wanted > 0 ? clamp((avail - rigid - flexMin) / wanted, 0.35, 1) : 1;
  let room = Math.max(0, avail - rigid - wanted * k);
  const len = new Map<Part, number>();
  // who falls under its minimum gets the minimum, and the others share what is left
  let left = [...flex];
  while (left.length) {
    const w = left.reduce((s, p) => s + p.weight, 0) || 1;
    const low = left.filter((p) => (room * p.weight) / w < p.min);
    if (!low.length || low.length === left.length) {
      const m = left.reduce((s, p) => s + p.min, 0);
      for (const p of left) len.set(p, low.length ? (room * p.min) / m : (room * p.weight) / w);
      break;
    }
    for (const p of low) { len.set(p, p.min); room -= p.min; }
    left = left.filter((p) => !low.includes(p));
  }
  return parts.map((p) => (p.rigid ? p.fixed! : p.fixed !== undefined ? p.fixed * k : len.get(p) ?? 0));
}

const round = (r: Rect): Rect => { const x = Math.round(r.x), y = Math.round(r.y); return { x, y, w: Math.round(r.x + r.w) - x, h: Math.round(r.y + r.h) - y }; };

export function solve(ws: Workspace, vp: Viewport, ctx: SolveContext): Solved {
  const docked: Solved['docked'] = new Map();
  const splits: Split[] = [];
  const top = topOf(vp), bottom = Math.max(top, vp.h - TIME_H);
  if (vp.w <= COMPACT_W) return { docked, splits, open: { x: 0, y: top, w: vp.w, h: Math.max(0, bottom - RAIL_H - top) } };

  const items = { left: ws.docks.left.items.filter((i) => present(i, ctx)), right: ws.docks.right.items.filter((i) => present(i, ctx)), bottom: ws.docks.bottom.items.filter((i) => present(i, ctx)) };
  // the side docks share what the globe does not need
  const want = (d: DockId) => (items[d].length ? clamp(ws.docks[d].size, DOCK_SPEC[d].min, DOCK_SPEC[d].max) : 0);
  let lw = want('left'), rw = want('right');
  const sideRoom = vp.w - MIN_OPEN_W - 4 * GUT;
  if (lw + rw > sideRoom) {
    const over = lw + rw - sideRoom;
    const spareL = Math.max(0, lw - (lw && DOCK_SPEC.left.min)), spareR = Math.max(0, rw - (rw && DOCK_SPEC.right.min));
    const k = spareL + spareR > 0 ? Math.min(1, over / (spareL + spareR)) : 0;
    lw -= spareL * k;
    rw -= spareR * k;
  }
  const y0 = top, y1 = bottom - GUT;

  const side = (d: 'left' | 'right', w: number): number => {
    const list = items[d];
    if (!list.length) return 0;
    const x = d === 'left' ? GUT : vp.w - GUT - w;
    const lens = splitLength(y1 - y0, list.map((i) => (
      i.folded ? { fixed: HEAD_H, rigid: true, weight: 0, min: HEAD_H }
        : isStream(i.id) ? { fixed: HEAD_H + (w * 9) / 16, weight: 0, min: 120 }
          : { weight: i.weight, min: Math.min(PANELS[i.id].min.h, 140) })));
    let y = y0;
    list.forEach((i, n) => {
      docked.set(i.id, { ...round({ x, y, w, h: lens[n] }), dock: d, folded: !!i.folded });
      y += lens[n] + GUT;
      const next = list[n + 1];
      if (next && !i.folded && !next.folded && !isStream(i.id) && !isStream(next.id)) splits.push({ key: `${d}:${i.id}`, kind: 'share', dock: d, a: i.id, b: next.id, rect: { x, y: y - GUT, w, h: GUT } });
    });
    splits.push({ key: d, kind: 'dock', dock: d, rect: { x: d === 'left' ? x + w : x - GUT, y: y0, w: GUT, h: y1 - y0 } });
    return list.every((i) => i.folded) ? 0 : w + GUT; // only title bars: the globe keeps the room under them
  };
  const l = side('left', lw), r = side('right', rw);
  const open: Rect = { x: l, y: top, w: Math.max(0, vp.w - l - r), h: Math.max(0, bottom - top) };

  const row = items.bottom;
  if (row.length) {
    const folded = row.every((i) => i.folded);
    const h = folded ? HEAD_H : clamp(ws.docks.bottom.size, DOCK_SPEC.bottom.min, Math.min(DOCK_SPEC.bottom.max, y1 - y0 - MIN_OPEN_H));
    // beside the side docks, folded or not
    const x0 = items.left.length ? lw + 2 * GUT : GUT, x1 = vp.w - (items.right.length ? rw + 2 * GUT : GUT);
    const y = y1 - h;
    const lens = splitLength(x1 - x0, row.map((i) => (
      i.folded ? { fixed: FOLD_W, rigid: true, weight: 0, min: FOLD_W }
        : isStream(i.id) ? { fixed: ((h - HEAD_H) * 16) / 9, weight: 0, min: 160 }
          : { weight: i.weight, min: PANELS[i.id].min.w })));
    let x = x0;
    row.forEach((i, n) => {
      docked.set(i.id, { ...round(i.folded ? { x, y: y1 - HEAD_H, w: lens[n], h: HEAD_H } : { x, y, w: lens[n], h }), dock: 'bottom', folded: !!i.folded });
      x += lens[n] + GUT;
      const next = row[n + 1];
      if (next && !i.folded && !next.folded && !isStream(i.id) && !isStream(next.id)) splits.push({ key: `bottom:${i.id}`, kind: 'share', dock: 'bottom', a: i.id, b: next.id, rect: { x: x - GUT, y, w: GUT, h } });
    });
    if (!folded) splits.push({ key: 'bottom', kind: 'dock', dock: 'bottom', rect: { x: x0, y: y - GUT, w: x1 - x0, h: GUT } });
    open.h = Math.max(0, y - GUT - top);
  }
  return { docked, splits, open: round(open) };
}

/** Keep a free window usable: inside the space between the bars, or at least with its title bar in reach. */
export function clampFree(r: Rect, vp: Viewport): Rect {
  const top = topOf(vp);
  const w = Math.min(r.w, vp.w - 2 * GUT), h = Math.min(r.h, Math.max(HEAD_H, vp.h - top - TIME_H - GUT));
  return round({ x: clamp(r.x, 0, vp.w - w), y: clamp(r.y, top, vp.h - TIME_H - h), w, h });
}

/** A window let go of a dock is this wide at most, px, so it does not cover what it was beside. */
export const LIFT_W = 400;

/**
 * The size a dragged or released window has: a free one keeps its own, one leaving a dock takes a free window's. A size only,
 * never the rect it came from: callers spread it after the pointer's x and y, which an x and y in here would overwrite.
 */
export function liftedSize(id: WinId, from: { rect: Rect; dock: DockId | null }, vp: Viewport, streamW = LIFT_W): { w: number; h: number } {
  if (from.dock === null) return { w: from.rect.w, h: from.rect.h };
  if (isStream(id)) {
    const w = Math.min(streamW, vp.w * 0.5);
    return { w, h: Math.round((w * 9) / 16) + HEAD_H };
  }
  return { w: Math.min(LIFT_W, Math.max(from.rect.w, PANELS[id].min.w)), h: Math.min(PANELS[id].free.h, Math.max(from.rect.h, PANELS[id].min.h)) };
}

/** Where a window would go in a dock: before which of its windows (null: last). Not an index, because a dock can hold windows that take no room now. */
export interface DropTarget { dock: DockId; before: WinId | null }

/**
 * Where a dragged window would dock: the pointer is over a dock, or at an edge that has none. A window that was already free is
 * being moved about, often across the docks, so for it only a deliberate move counts: to the screen's edge, or onto the title bar
 * of a docked window. `solved` is the workspace without the window.
 */
export function dropTarget(solved: Solved, vp: Viewport, px: number, py: number, wasFree = false): DropTarget | null {
  if (vp.w <= COMPACT_W || py < topOf(vp) || py > vp.h) return null;
  const of = (d: DockId) => [...solved.docked].filter(([, r]) => r.dock === d).map(([id, r]) => ({ id, ...r }));
  const span = (rs: Rect[]) => ({ x0: Math.min(...rs.map((r) => r.x)), x1: Math.max(...rs.map((r) => r.x + r.w)), y0: Math.min(...rs.map((r) => r.y)) });
  const before = (rs: (Rect & { id: WinId })[], at: number, axis: 'x' | 'y') => rs.find((r) => at <= r[axis] + (axis === 'x' ? r.w : r.h) / 2)?.id ?? null;
  const l = of('left'), r = of('right'), b = of('bottom');
  // over the title bar of one of the dock's windows
  const head = (rs: Rect[]) => rs.some((w) => px >= w.x && px < w.x + w.w && py >= w.y && py < w.y + HEAD_H);
  const over = (rs: Rect[], inside: () => boolean, edge: boolean) => (wasFree ? edge || head(rs) : rs.length ? inside() : edge);
  if (over(l, () => px < span(l).x1, px < EDGE_PX)) return { dock: 'left', before: before(l, py, 'y') };
  if (over(r, () => px > span(r).x0, px > vp.w - EDGE_PX)) return { dock: 'right', before: before(r, py, 'y') };
  if (over(b, () => py > span(b).y0, py > vp.h - TIME_H - EDGE_PX)) return { dock: 'bottom', before: before(b, px, 'x') };
  return null;
}

/**
 * The part of `open` that free windows leave clear, for the globe to move into: the empty rectangle with the longest short side
 * (the globe is round), the larger one among equals. When the windows leave no useful room, the whole of `open`: the globe stays behind them.
 */
export function clearOf(open: Rect, obstacles: readonly Rect[], least = 240): Rect {
  const x1 = open.x + open.w, y1 = open.y + open.h;
  const hit = obstacles.filter((o) => o.x < x1 && o.x + o.w > open.x && o.y < y1 && o.y + o.h > open.y);
  if (!hit.length) return open;
  const edges = (lo: number, hi: number, a: (o: Rect) => number, b: (o: Rect) => number) => [...new Set([lo, hi, ...hit.flatMap((o) => [a(o), b(o)])])].filter((v) => v >= lo && v <= hi).sort((p, q) => p - q);
  const xs = edges(open.x, x1, (o) => o.x - GUT, (o) => o.x + o.w + GUT), ys = edges(open.y, y1, (o) => o.y - GUT, (o) => o.y + o.h + GUT);
  let best = open, score = -1;
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) for (let m = 0; m < ys.length; m++) for (let n = m + 1; n < ys.length; n++) {
    const r = { x: xs[i], y: ys[m], w: xs[j] - xs[i], h: ys[n] - ys[m] };
    if (hit.some((o) => o.x < r.x + r.w && o.x + o.w > r.x && o.y < r.y + r.h && o.y + o.h > r.y)) continue;
    const s = Math.min(r.w, r.h) + (r.w * r.h) / 1e7;
    if (s > score) { score = s; best = r; }
  }
  return Math.min(best.w, best.h) >= least ? best : open;
}

// ------------------------------------------------------------------ persistence

export const WORKSPACE_KEY = 'eio.workspace.v1';
export const LAYOUTS_KEY = 'eio.layouts.v1';
export const MAX_LAYOUTS = 8;
export interface SavedLayout { name: string; ws: Workspace }

export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Read a stored workspace: anything unknown, doubled or out of range is dropped; null when there is no workspace in it at all. */
export function readWorkspace(v: unknown): Workspace | null {
  if (!isObj(v) || !isObj(v.docks)) return null;
  const seen = new Set<string>();
  const take = (id: unknown): id is WinId => typeof id === 'string' && (isPanelId(id) || /^stream:https:\/\//.test(id)) && !seen.has(id) && !!seen.add(id);
  const docks = {} as Record<DockId, Dock>;
  for (const d of DOCK_IDS) {
    const raw = v.docks[d];
    const spec = DOCK_SPEC[d];
    const items: DockItem[] = [];
    if (isObj(raw) && Array.isArray(raw.items)) for (const i of raw.items) {
      if (isObj(i) && take(i.id)) items.push({ id: i.id, weight: num(i.weight) && i.weight > 0 ? i.weight : 1, ...(i.folded === true ? { folded: true } : {}) });
    }
    docks[d] = { size: isObj(raw) && num(raw.size) ? clamp(raw.size, spec.min, spec.max) : spec.def, items };
  }
  const free: Workspace['free'] = {};
  if (isObj(v.free)) for (const id of PANEL_IDS) {
    const r = v.free[id];
    if (isObj(r) && num(r.x) && num(r.y) && num(r.w) && num(r.h) && take(id)) free[id] = { x: r.x, y: r.y, w: Math.max(PANELS[id].min.w, r.w), h: Math.max(PANELS[id].min.h, r.h), ...(r.folded === true ? { folded: true } : {}) };
  }
  const order = Array.isArray(v.front) ? v.front.filter((f): f is WinId => typeof f === 'string' && ((isPanelId(f) && !!free[f]) || (/^stream:https:\/\//.test(f) && !seen.has(f)))) : [];
  const front = [...new Set([...PANEL_IDS.filter((id) => free[id] && !order.includes(id)), ...order])];
  return { docks, free, front };
}

export function parseWorkspace(raw: string | null | undefined): Workspace {
  try {
    return (raw && readWorkspace(JSON.parse(raw))) || defaultWorkspace();
  } catch {
    return defaultWorkspace();
  }
}

export function parseLayouts(raw: string | null | undefined): SavedLayout[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(v)) return [];
    return v.flatMap((l) => {
      const ws = isObj(l) ? readWorkspace(l.ws) : null;
      return ws && isObj(l) && typeof l.name === 'string' && l.name.trim() ? [{ name: l.name.trim().slice(0, 40), ws }] : [];
    }).slice(0, MAX_LAYOUTS);
  } catch {
    return [];
  }
}

/** A layout to keep: without the streams, which come and go. */
export function withoutStreams(ws: Workspace): Workspace {
  const docks = { ...ws.docks };
  for (const d of DOCK_IDS) docks[d] = { ...docks[d], items: docks[d].items.filter((i) => !isStream(i.id)) };
  return { docks, free: ws.free, front: ws.front.filter((f) => !isStream(f)) };
}

/** Do two workspaces show the same arrangement (sizes to the pixel, shares as proportions)? */
export function sameLayout(a: Workspace, b: Workspace): boolean {
  const key = (ws: Workspace) => {
    const w = withoutStreams(ws);
    return JSON.stringify([DOCK_IDS.map((d) => {
      const { size, items } = w.docks[d];
      const sum = items.reduce((s, i) => s + i.weight, 0) || 1;
      return [items.length ? size : 0, items.map((i) => [i.id, Math.round((i.weight / sum) * 100), !!i.folded])];
    }), PANEL_IDS.map((id) => w.free[id] ?? null)]);
  };
  return key(a) === key(b);
}
