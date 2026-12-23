import { DEFAULT_SKIN } from '../lib/skin';
import { DEFAULT_SKY_TRANSITION } from '../lib/sky-transition';
import { useHints } from './hints';
import { usePlayerPrefs } from './player';
import { useSkin } from './skin';
import { useView } from './view';
import { atDefaultLayout, resetLayout, useWorkspace } from './workspace';
import { useBoot } from './boot';

/** Put the choices the Settings panel lists back to how a new browser starts. View menu toggles are left alone. */
export function restoreDefaults(): void {
  const view = useView.getState();
  view.setDetail(true);
  view.setSurfaceAuto(true);
  view.setSmoothCamera(true);
  view.setSkyTransition(DEFAULT_SKY_TRANSITION);
  usePlayerPrefs.getState().setNativeControls(false);
  resetLayout();
  useWorkspace.getState().setMakeWay(true);
  useBoot.getState().setEnabled(true);
  useHints.getState().setOn(true); // the hints already had stay had (Show again is its own button)
  useSkin.getState().setSkin(DEFAULT_SKIN);
}

/** Whether every choice `restoreDefaults` covers is already at its default. */
export function atDefaults(): boolean {
  const v = useView.getState();
  return v.detail && v.surfaceAuto && v.smoothCamera && v.skyTransition === DEFAULT_SKY_TRANSITION && !usePlayerPrefs.getState().nativeControls && atDefaultLayout() && useWorkspace.getState().makeWay && useBoot.getState().enabled && useHints.getState().on
    && useSkin.getState().skin === DEFAULT_SKIN;
}
