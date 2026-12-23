import { useCallback, useRef, useState, type FormEvent } from 'react';
import { MAX_LAYOUTS, PRESETS, isStream, sameLayout, solve, type Workspace } from '../lib/workspace';
import { useWorkspace } from '../state/workspace';
import { useDismiss } from './hooks';

/** The window a thumbnail stands for, and the thumbnail, px. */
const VP = { w: 1440, h: 860 };
const TW = 88, TH = 52;

/** A layout in small: the same `solve` that places the real panels, on a 1440 px window. */
function Thumb({ ws }: { ws: Workspace }) {
  const ids = Object.values(ws.docks).flatMap((d) => d.items.map((i) => i.id)).filter(isStream);
  const s = solve(ws, VP, { streams: new Set(ids), selectionEmpty: false });
  const kx = TW / VP.w, ky = TH / VP.h;
  const rects = [...s.docked, ...Object.entries(ws.free)] as [string, { x: number; y: number; w: number; h: number }][];
  const o = s.open;
  return (
    <svg className="thumb" width={TW} height={TH} viewBox={`0 0 ${TW} ${TH}`} aria-hidden="true">
      <circle cx={(o.x + o.w / 2) * kx} cy={(o.y + o.h / 2) * ky} r={Math.min(o.w * kx, o.h * ky) * 0.33} />
      {rects.map(([id, r]) => <rect key={id} className={isStream(id as never) ? 'video' : undefined} x={r.x * kx + 0.5} y={r.y * ky} width={Math.max(1, r.w * kx - 1)} height={Math.max(1, r.h * ky - 1)} rx="1.5" />)}
    </svg>
  );
}

/** Top bar "Layout": ready-made arrangements of the panels, the user's own, and putting everything away (Z). */
export function LayoutMenu() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, root, close, button);
  const { ws, saved, clear } = useWorkspace();
  const act = useWorkspace.getState;

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    act().save(name);
    setName('');
  };
  const cell = (key: string, label: string, hint: string, layout: Workspace, apply: () => void, forget?: () => void) => {
    const on = !clear && sameLayout(ws, layout);
    return (
      <div key={key} className={on ? 'layout-cell on' : 'layout-cell'}>
        <button className="layout-pick" aria-pressed={on} onClick={apply} title={hint}><Thumb ws={layout} /><span>{label}</span></button>
        {forget && <button className="layout-forget" onClick={forget} aria-label={`Delete the layout ${label}`} title="Delete this layout">&times;</button>}
      </div>
    );
  };
  return (
    <div className="menu-anchor" ref={root}>
      <button ref={button} className={open ? 'key on' : 'key'} onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="dialog" title="Arrange the panels">
        Layout
        <svg className="caret" width="8" height="5" viewBox="0 0 8 5" aria-hidden="true"><path d="M.5.5 4 4 7.5.5" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
      </button>
      {open && (
        <div className="popover layout-pop" role="dialog" aria-label="Layout">
          <div className="layout-grid">
            {PRESETS.map((p) => cell(p.id, p.label, p.hint, p.make(p.id === 'watch' ? ['stream:https://a', 'stream:https://b'] : []), () => act().applyPreset(p.id)))}
          </div>
          <div className="pop-title">Your layouts</div>
          {saved.length > 0 && <div className="layout-grid">{saved.map((l) => cell(l.name, l.name, `Use the layout ${l.name}`, l.ws, () => act().apply(l.ws), () => act().forget(l.name)))}</div>}
          <form className="layout-save" onSubmit={save}>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="Name this arrangement" aria-label="Name for the current layout" />
            <button className="key" disabled={!name.trim()}>Save layout</button>
          </form>
          {saved.length >= MAX_LAYOUTS && <div className="menu-note">Eight are kept: saving another drops the oldest.</div>}
          <label className="menu-row">
            <input type="checkbox" className="switch" checked={clear} onChange={(e) => act().setClear(e.target.checked)} />
            <span className="menu-name">Put panels away</span>
            <span className="menu-hint">Only the globe and video windows. Z does the same</span>
          </label>
        </div>
      )}
    </div>
  );
}
