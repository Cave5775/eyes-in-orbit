import { useCallback, useRef, useState } from 'react';
import { SKINS, type SkinId } from '../lib/skin';
import { SKY_TRANSITIONS, type SkyTransitionId } from '../lib/sky-transition';
import { useBoot } from '../state/boot';
import { useHints } from '../state/hints';
import { usePlayerPrefs } from '../state/player';
import { atDefaults, restoreDefaults } from '../state/settings';
import { useSkin } from '../state/skin';
import { useView } from '../state/view';
import { atDefaultLayout, resetLayout, useWorkspace } from '../state/workspace';
import { useDismiss } from './hooks';
import type { IconId } from './menu-icons';
import { Action, Group, Tile, TipLine, useTips, type Tip } from './MenuTiles';

interface Row extends Tip { icon: IconId; short?: string; on: boolean; set(on: boolean): void }

/** Faces too narrow for the whole name. */
const SHORT_SKIN: Partial<Record<SkinId, string>> = { mission: 'Mission' };
const SHORT_SKY: Partial<Record<SkyTransitionId, string>> = { zoom: 'Zoom' };

/**
 * Top bar Settings (gear): set-and-forget choices, as opposed to the View menu's quick toggles. Each choice is remembered by
 * the store that owns it. Closes on an outside click and on Esc.
 */
export function SettingsMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, root, close, button);

  return (
    <div className="menu-anchor" ref={root}>
      <button
        ref={button} className={open ? 'key icon-key on' : 'key icon-key'} onClick={() => setOpen((o) => !o)}
        aria-expanded={open} aria-haspopup="dialog" aria-label="Settings" title="Settings: appearance, imagery, camera, video and layout preferences">
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor">
          <circle cx="8" cy="8" r="4.6" strokeWidth="1.6" />
          <circle cx="8" cy="8" r="1.7" strokeWidth="1.2" />
          <path d="M8 1v2.4M8 12.6V15M1 8h2.4M12.6 8H15M3.05 3.05l1.7 1.7M11.25 11.25l1.7 1.7M3.05 12.95l1.7-1.7M11.25 4.75l1.7-1.7" strokeWidth="2" />
        </svg>
      </button>
      {open && <SettingsPanel />}
    </div>
  );
}

export function SettingsPanel() {
  const detail = useView((s) => s.detail);
  const surfaceAuto = useView((s) => s.surfaceAuto);
  const smoothCamera = useView((s) => s.smoothCamera);
  const native = usePlayerPrefs((s) => s.nativeControls);
  const moved = useWorkspace((s) => s.ws) && !atDefaultLayout();
  const makeWay = useWorkspace((s) => s.makeWay);
  const boot = useBoot((s) => s.enabled);
  const skin = useSkin((s) => s.skin);
  const hints = useHints((s) => s.on);
  const hintsSeen = useHints((s) => s.seen.length);
  const skyTransition = useView((s) => s.skyTransition);
  // the subscriptions above cover every store atDefaults reads
  const defaults = atDefaults();
  const tips = useTips();

  const display: Row[] = [
    { icon: 'earthDetail', label: 'Close-up Earth imagery', short: 'Earth detail', hint: 'Stream finer maps below about 2,600 km (uses more data)', on: detail, set: (on) => useView.getState().setDetail(on) },
    { icon: 'opening', label: 'Opening animation', short: 'Intro', hint: 'The start-up sequence. Any key or click skips it; reduced motion turns it off', on: boot, set: (on) => useBoot.getState().setEnabled(on) },
    {
      icon: 'surface', label: 'Surface view near the Earth', short: 'Level view',
      hint: 'Selecting something near the Earth levels the camera with its horizon, north up. S or Surface does too',
      on: surfaceAuto, set: (on) => useView.getState().setSurfaceAuto(on),
    },
    {
      icon: 'smooth', label: 'Smooth camera', short: 'Smooth',
      hint: 'Orbit, zoom and pan glide to a stop after you let go; off, the view follows the pointer exactly. No glide with reduced motion',
      on: smoothCamera, set: (on) => useView.getState().setSmoothCamera(on),
    },
  ];
  const more: Row[] = [
    {
      icon: 'makeWay', label: 'Move the globe clear of windows', short: 'Make room', hint: 'A floating window pushes the view into the space it leaves free',
      on: makeWay, set: (on) => useWorkspace.getState().setMakeWay(on),
    },
    {
      icon: 'youtube', label: "YouTube's own controls", short: 'YouTube bar', hint: "Players opened from now on show YouTube's control bar instead of the app's strip",
      on: native, set: (on) => usePlayerPrefs.getState().setNativeControls(on),
    },
    { icon: 'hints', label: 'Hints', hint: 'A short tip now and then, about what you are doing. Each shows once', on: hints, set: (on) => useHints.getState().setOn(on) },
  ];
  const actions = [
    {
      icon: 'layout' as const, label: 'Reset layout', hint: moved ? 'Put the panels back where they start. Your arrangement is remembered in this browser' : 'Panels are where they start',
      disabled: !moved, onClick: resetLayout,
    },
    {
      icon: 'hints' as const, label: 'Show hints again', hint: hintsSeen ? 'Forget which hints you have had, so each can show once more' : 'You have had no hints yet',
      disabled: !hintsSeen, onClick: () => useHints.getState().reset(),
    },
    { icon: 'restore' as const, label: 'Restore defaults', hint: 'Put every setting above back to how a new browser starts', disabled: defaults, onClick: restoreDefaults },
  ];
  const skins = SKINS.map((s) => ({ ...s, short: SHORT_SKIN[s.id] }));
  const skies = SKY_TRANSITIONS.map((t) => ({ ...t, short: SHORT_SKY[t.id], hint: `${t.hint}. Sky view in and out; reduced motion always cuts` }));

  const tiles = (rows: Row[]) => rows.map(({ on, set, ...r }) => <Tile key={r.label} {...r} tips={tips} checked={on} onChange={set} />);

  return (
    <div className="popover menu-pop tile-menu settings-pop" role="dialog" aria-label="Settings">
      <Group title="Skin">
        {skins.map((s) => (
          <Tile
            key={s.id} tips={tips} name="skin" value={s.id} label={s.label} short={s.short} hint={s.hint} checked={skin === s.id}
            onChange={() => useSkin.getState().setSkin(s.id)} art={<span className="skin-prev" data-preview={s.id} aria-hidden="true"><i /><i /></span>}
          />
        ))}
      </Group>
      <Group title="Display and camera">{tiles(display)}</Group>
      <Group title="Sky view transition" className="segments">
        {skies.map((t) => (
          <Tile
            key={t.id} tips={tips} name="sky-transition" value={t.id} icon={t.id} label={t.label} short={t.short} hint={t.hint} checked={skyTransition === t.id}
            onChange={() => useView.getState().setSkyTransition(t.id)}
          />
        ))}
      </Group>
      <Group title="Windows, video and help">{tiles(more)}</Group>
      <div className="tile-actions">
        {actions.map((a) => <Action key={a.label} {...a} tips={tips} />)}
      </div>
      <TipLine tip={[...skins, ...display, ...skies, ...more, ...actions].find((r) => r.label === tips.key)} />
    </div>
  );
}
