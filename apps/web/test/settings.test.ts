import { describe, expect, it } from 'vitest';
import { usePlayerPrefs } from '../src/state/player';
import { atDefaults, restoreDefaults } from '../src/state/settings';
import { useSkin } from '../src/state/skin';
import { useView } from '../src/state/view';
import { atDefaultLayout, useWorkspace } from '../src/state/workspace';

describe('restore defaults', () => {
  it('puts every Settings choice back and leaves the View menu toggles alone', () => {
    useView.setState({ detail: false, surfaceAuto: false, labels: false, skyTransition: 'iris' });
    usePlayerPrefs.setState({ nativeControls: true });
    useWorkspace.getState().applyPreset('launch');
    useWorkspace.getState().setMakeWay(false);
    useSkin.getState().setSkin('terminal');
    expect(atDefaults()).toBe(false);

    restoreDefaults();

    expect(atDefaults()).toBe(true);
    expect(useView.getState()).toMatchObject({ detail: true, surfaceAuto: true, labels: false, skyTransition: 'crossfade' });
    expect(usePlayerPrefs.getState().nativeControls).toBe(false);
    expect(atDefaultLayout()).toBe(true);
    expect(useSkin.getState().skin).toBe('orbit');
  });

  it('counts the sky view transition: any other than crossfade is not the default', () => {
    restoreDefaults();
    useView.getState().setSkyTransition('sweep');
    expect(atDefaults()).toBe(false);
    restoreDefaults();
    expect(atDefaults()).toBe(true);
    expect(useView.getState().skyTransition).toBe('crossfade');
  });

  it('counts the skin: a skin other than orbit is not the default', () => {
    restoreDefaults();
    expect(atDefaults()).toBe(true);
    for (const id of ['classic', 'terminal', 'mission'] as const) {
      useSkin.getState().setSkin(id);
      expect(atDefaults(), id).toBe(false);
    }
    restoreDefaults();
    expect(atDefaults()).toBe(true);
  });
});
