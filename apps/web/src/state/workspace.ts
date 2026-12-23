import { create } from 'zustand';
import {
  DOCK_IDS, LAYOUTS_KEY, MAX_LAYOUTS, PANEL_IDS, PRESETS, WORKSPACE_KEY, defaultWorkspace, dockWindow, isStream, openPanel, parseLayouts, parseWorkspace, placeOf, removeWindow,
  sameLayout, setFolded, streamId, toFront, withoutStreams, type PanelId, type PresetId, type Rect, type SavedLayout, type StorageLike, type StreamId, type Workspace,
} from '../lib/workspace';
import { raisedWindows, type FloatWindow } from '../lib/floating';
import { useStore } from './store';

/** Where the panels are (lib/workspace.ts), remembered in this browser, and the layouts the user has saved. */
interface WorkspaceState {
  ws: Workspace;
  saved: SavedLayout[];
  /** every panel is put away for the moment (Z): nothing about the layout changes, and it is not remembered */
  clear: boolean;
  /** the panel in the sheet of the compact layout (narrow windows) */
  sheet: PanelId | null;
  /** the uncovered part of the scene, for the overlay controls, and the part of it that free windows leave clear, for the camera */
  open: Rect | null;
  stage: Rect | null;
  /** the globe moves out from under free windows */
  makeWay: boolean;
  update(fn: (ws: Workspace) => Workspace): void;
  setClear(on: boolean): void;
  setSheet(id: PanelId | null): void;
  setOpen(open: Rect, stage: Rect): void;
  setMakeWay(on: boolean): void;
  togglePanel(id: PanelId): void;
  /** make sure a panel can be seen and used, from code: opened, unfolded, in front of Z (the Enter key opens Objects for its search field) */
  reveal(id: PanelId): void;
  applyPreset(id: PresetId): void;
  save(name: string): void;
  forget(name: string): void;
  apply(ws: Workspace): void;
}

export const MAKE_WAY_KEY = 'eio.makeWay';

function storage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
const read = (key: string): string | null => { try { return storage()?.getItem(key) ?? null; } catch { return null; } };
const write = (key: string, value: string): void => { try { storage()?.setItem(key, value); } catch { /* private window: it lasts as long as the page */ } };

const sameRect = (a: Rect | null, b: Rect) => !!a && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
const openStreams = (): StreamId[] => useStore.getState().floats.map((f) => streamId(f.url));

export const useWorkspace = create<WorkspaceState>((set, get) => {
  const put = (ws: Workspace) => {
    if (ws === get().ws) return;
    set({ ws });
    write(WORKSPACE_KEY, JSON.stringify(ws));
  };
  const keep = (saved: SavedLayout[]) => { set({ saved }); write(LAYOUTS_KEY, JSON.stringify(saved)); };
  return {
    ws: parseWorkspace(read(WORKSPACE_KEY)),
    saved: parseLayouts(read(LAYOUTS_KEY)),
    clear: false,
    sheet: null,
    open: null,
    stage: null,
    makeWay: read(MAKE_WAY_KEY) !== 'off',
    update: (fn) => put(fn(get().ws)),
    setClear: (clear) => set({ clear }),
    setSheet: (sheet) => set({ sheet }),
    setOpen: (open, stage) => { if (!sameRect(get().open, open) || !sameRect(get().stage, stage)) set({ open, stage }); },
    setMakeWay: (makeWay) => { set({ makeWay }); write(MAKE_WAY_KEY, makeWay ? 'on' : 'off'); },
    togglePanel: (id) => {
      set({ clear: false });
      put(placeOf(get().ws, id) === 'closed' ? openPanel(get().ws, id) : removeWindow(get().ws, id));
    },
    reveal: (id) => {
      set({ clear: false, sheet: id });
      put(setFolded(openPanel(get().ws, id), id, false));
    },
    applyPreset: (id) => get().apply(PRESETS.find((p) => p.id === id)!.make(openStreams())),
    save: (name) => {
      const n = name.trim().slice(0, 40);
      if (n) keep([...get().saved.filter((l) => l.name !== n), { name: n, ws: withoutStreams(get().ws) }].slice(-MAX_LAYOUTS));
    },
    forget: (name) => keep(get().saved.filter((l) => l.name !== name)),
    // streams a layout does not place stay as they are: docked where they were, or free
    apply: (next) => {
      const now = get().ws;
      let ws = next;
      for (const id of openStreams()) {
        if (placeOf(ws, id) !== 'closed') continue;
        const p = placeOf(now, id);
        ws = typeof p === 'object' && ws.docks[p.dock].items.length ? dockWindow(ws, id, p.dock, p.index) : { ...ws, front: [...ws.front, id] };
      }
      set({ clear: false });
      put(ws);
    },
  };
});

export const atDefaultLayout = (): boolean => sameLayout(useWorkspace.getState().ws, defaultWorkspace());
export const resetLayout = (): void => useWorkspace.getState().apply(defaultWorkspace());

/** Which panels are on screen or in a dock. */
export const openPanels = (ws: Workspace): PanelId[] => PANEL_IDS.filter((id) => placeOf(ws, id) !== 'closed');

/** Streams come and go in the main store: a new one starts free and in front, one opened again comes to the front, a closed one leaves its dock. */
export function syncStreams(before: readonly FloatWindow[] = []): void {
  const open = new Set(openStreams());
  useWorkspace.getState().update((ws) => {
    let next = ws;
    for (const id of open) if (placeOf(next, id) === 'closed') next = { ...next, front: [...next.front, id] };
    for (const id of [...DOCK_IDS.flatMap((d) => ws.docks[d].items.map((i) => i.id)), ...ws.front]) if (isStream(id) && !open.has(id)) next = removeWindow(next, id);
    for (const url of raisedWindows(before, useStore.getState().floats)) next = toFront(next, streamId(url));
    return next;
  });
}
syncStreams();
useStore.subscribe((s, p) => { if (s.floats !== p.floats) syncStreams(p.floats); });
