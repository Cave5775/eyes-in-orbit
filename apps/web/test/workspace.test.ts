import { beforeEach, describe, expect, it } from 'vitest';
import {
  GUT, HEAD_H, LIFT_W, MAX_LAYOUTS, PANELS, PANEL_IDS, PRESETS, TICKER_H, TIME_H, TOP_H, keepsContent, topHeight, unfoldsOnDock, clampFree, clearOf, defaultWorkspace, dockWindow, dropTarget, freeWindow, liftedSize, openPanel,
  parseLayouts, parseWorkspace, placeOf, removeWindow, sameLayout, setDockSize, setFolded, setShare, solve, splitLength, streamId, toFront, withoutStreams,
  type Rect, type SolveContext, type Workspace,
} from '../src/lib/workspace';
import { useStore } from '../src/state/store';
import { atDefaultLayout, openPanels, resetLayout, useWorkspace } from '../src/state/workspace';

const VP = { w: 1440, h: 900 };
const A = streamId('https://a.example/1'), B = streamId('https://b.example/2');
const ctx = (over: Partial<SolveContext> = {}): SolveContext => ({ streams: new Set([A, B]), selectionEmpty: false, ...over });
const hits = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const ids = (ws: Workspace, d: 'left' | 'right' | 'bottom') => ws.docks[d].items.map((i) => i.id);

describe('solve', () => {
  it('lays every preset out inside the bars, with no two windows and no window and the open part overlapping', () => {
    for (const vp of [VP, { w: 1920, h: 1080 }, { w: 1100, h: 700 }, { w: 900, h: 640 }]) for (const p of PRESETS) {
      const s = solve(p.make([A, B]), vp, ctx());
      const rects = [...s.docked].map(([, r]) => r);
      rects.forEach((r, i) => {
        const at = `${p.id} ${vp.w}x${vp.h} #${i}`;
        expect(r.x, at).toBeGreaterThanOrEqual(0);
        expect(r.x + r.w, at).toBeLessThanOrEqual(vp.w);
        expect(r.y, at).toBeGreaterThanOrEqual(TOP_H);
        expect(r.y + r.h, at).toBeLessThanOrEqual(vp.h - TIME_H);
        expect(hits(r, s.open), at).toBe(false);
        for (const o of rects.slice(i + 1)) expect(hits(r, o), at).toBe(false);
      });
      expect(s.open.w, `${p.id} ${vp.w}`).toBeGreaterThanOrEqual(280);
    }
  });
  it('gives the room of an empty selection panel back to the globe', () => {
    const ws = defaultWorkspace();
    const full = solve(ws, VP, ctx()), empty = solve(ws, VP, ctx({ selectionEmpty: true }));
    expect(empty.docked.has('selection')).toBe(false);
    expect(empty.open.w).toBeGreaterThan(full.open.w);
  });
  it('has no docks in a narrow window', () => {
    expect(solve(defaultWorkspace(), { w: 800, h: 900 }, ctx()).docked.size).toBe(0);
  });
  it('leaves a folded window its title bar', () => {
    expect(solve(setFolded(defaultWorkspace(), 'objects', true), VP, ctx()).docked.get('objects')!.h).toBe(HEAD_H);
  });
});

describe('the headline row', () => {
  it('is its own row only between a phone and a wide window, and only with headlines', () => {
    for (const w of [561, 700, 1000, 1100]) expect(topHeight(w, true), `${w}`).toBe(TOP_H + TICKER_H);
    for (const w of [390, 560, 1101, 1440]) expect(topHeight(w, true), `${w}`).toBe(TOP_H);
    expect(topHeight(1000, false)).toBe(TOP_H);
  });
  it('moves the docks, the open part and free windows below it', () => {
    const vp = { w: 1000, h: 700, top: TOP_H + TICKER_H };
    const s = solve(defaultWorkspace(), vp, ctx());
    for (const [id, r] of s.docked) expect(r.y, id).toBeGreaterThanOrEqual(vp.top);
    expect(s.open.y).toBe(vp.top);
    expect(s.open.y + s.open.h).toBeLessThanOrEqual(vp.h - TIME_H);
    expect(solve(defaultWorkspace(), { w: 700, h: 900, top: vp.top }, ctx()).open.y).toBe(vp.top);
    const r = clampFree({ x: 0, y: 0, w: 300, h: 2000 }, vp);
    expect(r.y).toBe(vp.top);
    expect(r.y + r.h).toBeLessThanOrEqual(vp.h - TIME_H);
  });
});

describe('a panel off the screen', () => {
  const wide = { compact: false, sheet: null, selectionEmpty: false };
  it('keeps its content while it is only put away or behind another in the sheet', () => {
    const ws = defaultWorkspace();
    for (const id of ['objects', 'selection', 'launches'] as const) {
      expect(keepsContent(ws, id, wide), id).toBe(true);
      expect(keepsContent(ws, id, { ...wide, compact: true, sheet: 'observatories' }), id).toBe(true);
      expect(keepsContent(ws, id, { ...wide, compact: true }), id).toBe(true);
    }
  });
  it('lets it go once closed, and a selection with nothing selected', () => {
    const ws = removeWindow(defaultWorkspace(), 'objects');
    expect(keepsContent(ws, 'objects', wide)).toBe(false);
    expect(keepsContent(ws, 'objects', { ...wide, sheet: 'objects' })).toBe(false); // a sheet left over from a narrow window
    expect(keepsContent(ws, 'objects', { ...wide, compact: true, sheet: 'objects' })).toBe(true);
    expect(keepsContent(defaultWorkspace(), 'selection', { ...wide, selectionEmpty: true })).toBe(false);
  });
});

describe('docking a stream', () => {
  it('restores only a free one that was folded (minimised in the main store)', () => {
    expect(unfoldsOnDock(A, { dock: null, folded: true })).toBe(true);
    expect(unfoldsOnDock(A, { dock: 'right', folded: true })).toBe(false);
    expect(unfoldsOnDock(A, { dock: null, folded: false })).toBe(false);
    expect(unfoldsOnDock('objects', { dock: null, folded: true })).toBe(false);
  });
});

describe('splitLength', () => {
  it('shares by weight, fills the length and honours minimums', () => {
    expect(splitLength(300 + GUT, [{ weight: 2, min: 10 }, { weight: 1, min: 10 }])).toEqual([200, 100]);
    expect(splitLength(300 + GUT, [{ weight: 100, min: 10 }, { weight: 1, min: 80 }])).toEqual([220, 80]);
  });
});

describe('moving windows', () => {
  it('docks before a named window, at an index or at the end, and never twice', () => {
    const ws = defaultWorkspace();
    expect(ids(dockWindow(ws, 'launches', 'left', 'observatories'), 'left')).toEqual(['objects', 'launches', 'observatories']);
    expect(ids(dockWindow(ws, 'launches', 'left', 0), 'left')).toEqual(['launches', 'objects', 'observatories']);
    const end = dockWindow(ws, 'objects', 'left');
    expect(ids(end, 'left')).toEqual(['observatories', 'objects']);
    expect(ids(dockWindow(ws, 'launches', 'left'), 'bottom')).toEqual([]);
  });
  it('frees, raises, closes and reopens in the home dock', () => {
    let ws = freeWindow(freeWindow(defaultWorkspace(), 'objects', { x: 1, y: 2, w: 300, h: 400 }), 'launches');
    expect(placeOf(ws, 'objects')).toBe('free');
    expect(ws.front).toEqual(['objects', 'launches']);
    ws = toFront(ws, 'objects');
    expect(ws.front).toEqual(['launches', 'objects']);
    expect(toFront(ws, 'objects')).toBe(ws);
    ws = removeWindow(ws, 'objects');
    expect(placeOf(ws, 'objects')).toBe('closed');
    expect(placeOf(openPanel(ws, 'objects'), 'objects')).toMatchObject({ dock: 'left' });
  });
  it('moves the border between two windows without changing their sum, and stops at the minimum', () => {
    const ws = setFolded(defaultWorkspace(), 'observatories', false);
    const len = (w: Workspace) => new Map([...solve(w, VP, ctx()).docked].filter(([, r]) => r.dock === 'left').map(([id, r]) => [id, r.h]));
    const before = len(ws), sum = before.get('objects')! + before.get('observatories')!;
    const moved = len(setShare(ws, 'left', before, 'objects', 'observatories', -50));
    expect(Math.abs(moved.get('objects')! - (before.get('objects')! - 50))).toBeLessThanOrEqual(1);
    expect(Math.abs(moved.get('objects')! + moved.get('observatories')! - sum)).toBeLessThanOrEqual(1);
    expect(len(setShare(ws, 'left', before, 'objects', 'observatories', 5000)).get('observatories')).toBeGreaterThanOrEqual(119);
  });
  it('clamps a dock size and ignores junk', () => {
    expect(setDockSize(defaultWorkspace(), 'left', 9e9).docks.left.size).toBe(720);
    expect(setDockSize(defaultWorkspace(), 'left', NaN).docks.left.size).toBe(300);
  });
  it('keeps a free window between the bars', () => {
    expect(clampFree({ x: -500, y: -500, w: 300, h: 200 }, VP)).toEqual({ x: 0, y: TOP_H, w: 300, h: 200 });
    const r = clampFree({ x: 9999, y: 9999, w: 300, h: 200 }, VP);
    expect([r.x + r.w, r.y + r.h]).toEqual([VP.w, VP.h - TIME_H]);
  });
});

describe('dropTarget', () => {
  const s = solve(defaultWorkspace(), VP, ctx({ selectionEmpty: true }));
  it('names the dock under the pointer and the window to go before', () => {
    expect(dropTarget(s, VP, 100, 60)).toEqual({ dock: 'left', before: 'objects' });
    expect(dropTarget(s, VP, 100, 835)).toEqual({ dock: 'left', before: null });
    expect(dropTarget(s, VP, 1300, 750)).toEqual({ dock: 'bottom', before: null });
  });
  it('makes a dock at an empty edge and nothing over the globe', () => {
    expect(dropTarget(s, VP, 1430, 300)).toEqual({ dock: 'right', before: null });
    expect(dropTarget(s, VP, 800, 300)).toBeNull();
  });
});

describe('dragging a window that is already free', () => {
  const from = { rect: { x: 660, y: 350, w: 400, h: 178 }, dock: null };
  it('keeps its size only, so it goes where the pointer is', () => {
    for (const id of ['launches', A] as const) {
      const size = liftedSize(id, from, VP);
      expect(size).toStrictEqual({ w: 400, h: 178 });
      expect(clampFree({ x: 100, y: 200, ...size }, VP)).toEqual({ x: 100, y: 200, w: 400, h: 178 });
    }
  });
  it('gives a window leaving a dock the size of a free one', () => {
    const docked = { rect: { x: 316, y: 656, w: 1116, h: 178 }, dock: 'bottom' as const };
    expect(liftedSize('launches', docked, VP)).toStrictEqual({ w: LIFT_W, h: 178 });
    expect(liftedSize(A, docked, VP, 320)).toStrictEqual({ w: 320, h: 180 + HEAD_H });
  });
  it('crosses the docks without docking', () => {
    const s = solve(defaultWorkspace(), VP, ctx());
    for (const [x, y] of [[100, 300], [1200, 300], [700, 760]]) {
      expect(dropTarget(s, VP, x, y), `docked window ${x},${y}`).not.toBeNull();
      expect(dropTarget(s, VP, x, y, true), `free window ${x},${y}`).toBeNull();
    }
  });
  it('docks at the screen edge or over the title bar of a docked window', () => {
    const s = solve(defaultWorkspace(), VP, ctx());
    expect(dropTarget(s, VP, 10, 300, true)?.dock).toBe('left');
    expect(dropTarget(s, VP, 1430, 300, true)?.dock).toBe('right');
    expect(dropTarget(s, VP, 700, VP.h - TIME_H - 10, true)?.dock).toBe('bottom');
    for (const id of ['objects', 'selection', 'launches'] as const) {
      const r = s.docked.get(id)!;
      expect(dropTarget(s, VP, r.x + 80, r.y + 10, true), id).toEqual({ dock: r.dock, before: id });
    }
  });
});

describe('resizing between two windows', () => {
  it('leaves a folded or empty panel its share of the dock', () => {
    // objects and launches open, observatories folded between them
    let ws = setFolded(dockWindow(defaultWorkspace(), 'launches', 'left'), 'observatories', true);
    ws = dockWindow(ws, 'selection', 'left');
    const weights = (w: Workspace) => Object.fromEntries(w.docks.left.items.map((i) => [i.id, i.weight]));
    const before = weights(ws);
    const len = new Map([...solve(ws, VP, ctx({ selectionEmpty: true })).docked].filter(([, r]) => r.dock === 'left').map(([id, r]) => [id, r.h]));
    const next = weights(setShare(ws, 'left', len, 'objects', 'launches', -40));
    expect(next.observatories).toBe(before.observatories);
    expect(next.selection).toBe(before.selection);
    expect(next.objects + next.launches).toBeCloseTo(before.objects + before.launches, 9);
    expect(next.objects / next.launches).toBeCloseTo((len.get('objects')! - 40) / (len.get('launches')! + 40), 9);
  });
});

describe('clearOf', () => {
  const open = { x: 300, y: 44, w: 1100, h: 700 };
  it('is all of the open part with nothing in the way', () => {
    expect(clearOf(open, [])).toBe(open);
    expect(clearOf(open, [{ x: 0, y: 0, w: 100, h: 40 }])).toBe(open);
  });
  it('moves beside a free window and never overlaps it', () => {
    const w = { x: 900, y: 60, w: 460, h: 300 };
    const c = clearOf(open, [w]);
    expect(hits(c, w)).toBe(false);
    expect(c.x).toBe(300);
  });
  it('stays put when no useful room is left', () => {
    expect(clearOf(open, [{ x: 400, y: 100, w: 900, h: 600 }])).toBe(open);
  });
});

describe('stored workspaces', () => {
  it('round-trips every preset', () => {
    for (const p of PRESETS) expect(parseWorkspace(JSON.stringify(p.make([A])))).toEqual(p.make([A]));
  });
  it('is the default for nothing or junk, and drops unknown, doubled and unsafe windows', () => {
    for (const raw of [null, '', '{', '[]', '7', '{"docks":1}']) expect(parseWorkspace(raw)).toEqual(defaultWorkspace());
    const ws = parseWorkspace(JSON.stringify({ docks: { left: { size: 1e9, items: [{ id: 'objects', weight: -1 }, { id: 'objects' }, { id: 'nope' }, { id: 'stream:javascript:1' }] }, right: { items: [{ id: 'objects' }] } }, free: { objects: { x: 0, y: 0, w: 1, h: 1 }, launches: { x: 5, y: 5, w: 1, h: 'x' } } }));
    expect(ws.docks.left).toEqual({ size: 720, items: [{ id: 'objects', weight: 1 }] });
    expect(ws.docks.right.items).toEqual([]);
    expect(ws.free).toEqual({});
  });
  it('compares arrangements by proportion and without the streams', () => {
    const ws = defaultWorkspace();
    expect(sameLayout(ws, dockWindow(ws, A, 'right'))).toBe(true);
    expect(sameLayout(ws, setDockSize(ws, 'left', 400))).toBe(false);
    expect(withoutStreams(dockWindow(ws, A, 'right')).docks.right.items).toHaveLength(1);
  });
  it('keeps at most the allowed number of saved layouts, with names', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `L${i}`, ws: defaultWorkspace() }));
    expect(parseLayouts(JSON.stringify([{ name: ' ' }, ...many]))).toHaveLength(MAX_LAYOUTS);
    expect(parseLayouts('nope')).toEqual([]);
  });
});

describe('the workspace store', () => {
  const st = () => useWorkspace.getState();
  const float = (url: string) => ({ url, title: url, x: 0, y: 0, w: 320, h: 180, z: 1 });
  beforeEach(() => { useStore.setState({ floats: [] }); resetLayout(); for (const l of st().saved) st().forget(l.name); });

  it('shows, hides and reveals panels', () => {
    st().togglePanel('objects');
    expect(openPanels(st().ws)).not.toContain('objects');
    st().setClear(true);
    st().reveal('objects');
    expect(st().clear).toBe(false);
    expect(openPanels(st().ws)).toEqual(PANEL_IDS);
    expect(PANELS.objects.home).toBe('left');
  });
  it('reveals a folded panel unfolded', () => {
    st().update((w) => setFolded(w, 'objects', true));
    st().reveal('objects');
    expect(st().ws.docks.left.items.find((i) => i.id === 'objects')!.folded).toBeUndefined();
  });
  it('brings a stream opened again to the front, over a panel', () => {
    const url = 'https://www.youtube.com/embed/aaaaaaaaaaa?autoplay=1';
    const id = streamId(url);
    useStore.getState().openFloat(url, 'One');
    expect(st().ws.front.at(-1)).toBe(id);
    st().update((w) => freeWindow(w, 'objects'));
    expect(st().ws.front.at(-1)).toBe('objects');
    useStore.getState().openFloat(url, 'One');
    expect(st().ws.front.at(-1)).toBe(id);
  });
  it('saves a layout, returns to it and forgets it', () => {
    st().applyPreset('launch');
    st().save('  Mine ');
    resetLayout();
    expect(atDefaultLayout()).toBe(true);
    st().apply(st().saved[0].ws);
    expect(st().saved[0].name).toBe('Mine');
    expect(ids(st().ws, 'left')).toEqual(['launches']);
    st().forget('Mine');
    expect(st().saved).toEqual([]);
  });
  it('follows the open streams: new ones are free, a layout never loses one, closed ones leave', () => {
    const url = 'https://a.example/1';
    useStore.setState({ floats: [float(url)] as never });
    expect(placeOf(st().ws, A)).toBe('free');
    st().applyPreset('watch');
    expect(placeOf(st().ws, A)).toEqual({ dock: 'right', index: 0 });
    st().applyPreset('globe');
    expect(placeOf(st().ws, A)).not.toBe('closed');
    useStore.setState({ floats: [] });
    expect(placeOf(st().ws, A)).toBe('closed');
  });
});
