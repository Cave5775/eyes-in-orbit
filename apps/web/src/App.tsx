import { useEffect } from 'react';
import { focusesSearch, onScreen } from './lib/focus-search';
import { skyCoversScene } from './lib/sky-mode';
import { useBoot } from './state/boot';
import { runtime } from './state/runtime';
import { leaveSkyView } from './state/sky-flow';
import { useStore } from './state/store';
import { useView } from './state/view';
import { useWorkspace } from './state/workspace';
import { Boot } from './ui/Boot';
import { Hint } from './ui/Hint';
import { PerfOverlay } from './ui/PerfOverlay';
import { SceneView } from './ui/SceneView';
import { TimeBar } from './ui/TimeBar';
import { TopBar } from './ui/TopBar';
import { Workspace } from './ui/Workspace';

export function App() {
  const boot = useBoot((s) => s.phase);

  // Esc: drop selection and return to the Earth view (ignored while typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === 'Escape' && !(t instanceof HTMLInputElement && t.type === 'search' && t.value)) {
        // key repeat: the first Esc already left the sky view or the first-person view, and the repeats would fall through to resetView
        if (e.repeat) return;
        // the sky view: Esc leaves it and the first-person view under it in one step (the selection stays); further presses
        // while it is leaving are swallowed so they do not reset the view under the transition
        const sky = useView.getState().sky.phase;
        if (sky !== 'off') leaveSkyView();
        // first-person: the first Esc only steps back out of it (the selection stays); the next one is the usual reset
        else if (runtime.camera && useView.getState().firstPerson) runtime.camera.leaveFirstPerson();
        else useStore.getState().resetView();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Z puts the panels away and back; Enter brings the Objects panel up when its search field is out of reach (closed, folded,
  // put away, behind another panel); on screen it takes the key itself (ui/EntityBrowser.tsx)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const w = useWorkspace.getState();
      if (e.key.toLowerCase() === 'z' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat) {
        const t = e.target as HTMLElement | null;
        if (t?.closest?.('input, textarea, select, [contenteditable]')) return;
        w.setClear(!w.clear);
      } else {
        const field = () => document.querySelector<HTMLInputElement>('.panel.objects .search-box input');
        if (onScreen(field()) || !focusesSearch(e, { skyCovers: skyCoversScene(useView.getState().sky.phase), popoverOpen: !!document.querySelector('.popover, [aria-modal="true"]') })) return;
        e.preventDefault();
        w.reveal('objects');
        requestAnimationFrame(() => { field()?.focus(); field()?.select(); });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="app" data-boot={boot}>
      <SceneView />
      <Workspace />
      <TopBar />
      <TimeBar />
      <Hint />
      <PerfOverlay />
      <Boot />
    </div>
  );
}
