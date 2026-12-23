import { useCallback, useEffect, useRef, useState } from 'react';
import { PANELS, PANEL_IDS, PHONE_W, placeOf, type PanelId } from '../lib/workspace';
import { useMinorPlanetStatus } from '../state/minor-planet-status';
import { PANEL_INFO, usePanels } from '../state/panels';
import { useStore } from '../state/store';
import { useView } from '../state/view';
import { useWorkspace } from '../state/workspace';
import { useDismiss, useMediaQuery } from './hooks';
import type { IconId } from './menu-icons';
import { Group, Tile, TipLine, useTips, type Tip } from './MenuTiles';
import { MinorPlanetsControl } from './MinorPlanetsControl';

interface Row extends Tip { icon: IconId; on: boolean; toggle(): void; short?: string; badge?: string; disabled?: boolean }

/**
 * Top bar "View" menu: the quick show / hide toggles, as tiles. "Scene" holds what is laid over the globe (the headline ticker
 * among it), "What is drawn" which objects, "Panels" the panels of the workspace. Set-and-forget choices live in Settings
 * (SettingsMenu.tsx). Each choice is remembered where it was before (state/view.ts, state/store.ts highlight, state/panels.ts,
 * state/workspace.ts). Closes on an outside click and on Esc.
 */
export function ViewMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, root, close, button);
  useEffect(() => {
    if (open) root.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
  }, [open]);

  return (
    <div className="menu-anchor" ref={root}>
      <button
        ref={button} className={open ? 'key on' : 'key'} onClick={() => setOpen((o) => !o)}
        aria-expanded={open} aria-haspopup="true" title="What the scene shows, and which panels are open">
        View
        <svg className="caret" width="8" height="5" viewBox="0 0 8 5" aria-hidden="true"><path d="M.5.5 4 4 7.5.5" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
      </button>
      {open && <ViewPanel />}
    </div>
  );
}

const PANEL_ICONS: Record<PanelId, IconId> = { objects: 'objects', selection: 'selection', launches: 'launches', observatories: 'observatories' };

export function ViewPanel() {
  const visible = usePanels((s) => s.visible);
  const togglePanel = usePanels((s) => s.togglePanel);
  const ws = useWorkspace((s) => s.ws);
  const view = useView();
  const highlight = useStore((s) => s.highlight);
  const setHighlight = useStore((s) => s.setHighlight);
  const stored = useMinorPlanetStatus((s) => s.status.state === 'ready' || !!s.status.count);
  const tips = useTips();
  const phone = useMediaQuery(`(max-width: ${PHONE_W}px)`);

  const scene: Row[] = [
    { icon: 'labels', label: 'Labels', hint: 'Names of bodies, the selection and search matches', on: view.labels, toggle: view.toggleLabels },
    { icon: 'sunlight', label: 'Sunlight shading', short: 'Sunlight', hint: 'Off: light every body and model evenly, so the side away from the Sun shows its texture', on: view.sunShading, toggle: view.toggleSunShading },
    { icon: 'legend', label: PANEL_INFO.legend.label, short: 'Legend', hint: PANEL_INFO.legend.hint, on: visible.legend, toggle: () => togglePanel('legend') },
    {
      icon: 'ticker', label: PANEL_INFO.ticker.label, on: visible.ticker, toggle: () => togglePanel('ticker'),
      hint: phone ? `Not available on screens ${PHONE_W} px wide or narrower: there is no room for headlines` : PANEL_INFO.ticker.hint,
      disabled: phone, badge: phone ? 'Wide only' : undefined,
    },
  ];
  const drawn: Row[] = [
    { icon: 'drawAll', label: 'Draw everything', short: 'Draw all', hint: 'Off: only what is near the camera focus, the selection and search matches', on: view.scopeAll, toggle: view.toggleScope },
    { icon: 'highlight', label: 'Highlight', hint: 'Dim what the search leaves out instead of hiding it', on: highlight, toggle: () => setHighlight(!highlight) },
    {
      icon: 'minorPlanets', label: 'Minor planets', hint: 'About 1.4 million asteroids as points (approximate orbits); turning it on downloads about 70 MB once',
      on: view.minorPlanets, toggle: view.toggleMinorPlanets, badge: stored ? undefined : '70 MB',
    },
  ];
  const panels: Row[] = PANEL_IDS.map((id) => ({
    icon: PANEL_ICONS[id], label: PANELS[id].label, hint: PANELS[id].hint, on: placeOf(ws, id) !== 'closed', toggle: () => useWorkspace.getState().togglePanel(id),
  }));

  const tiles = (rows: Row[]) => rows.map(({ on, toggle, ...r }) => <Tile key={r.label} {...r} tips={tips} checked={on} onChange={toggle} />);

  return (
    <div className="popover menu-pop tile-menu" role="group" aria-label="View">
      <Group title="Scene">{tiles(scene)}</Group>
      <Group title="What is drawn">{tiles(drawn)}</Group>
      <MinorPlanetsControl />
      <Group title="Panels">{tiles(panels)}</Group>
      <TipLine tip={[...scene, ...drawn, ...panels].find((r) => r.label === tips.key)} />
    </div>
  );
}
