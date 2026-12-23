import { create } from 'zustand';

/**
 * The opening sequence (ui/Boot.tsx). `phase` is on `.app` as `data-boot`: the panels wait while it is `wait`, slide in on `open`
 * and are simply there on `done`. Whether it plays is remembered in this browser (`eio.boot`, only 'off' turns it off).
 */
export type BootPhase = 'wait' | 'open' | 'done';
export const BOOT_KEY = 'eio.boot';

const read = (): boolean => { try { return localStorage.getItem(BOOT_KEY) !== 'off'; } catch { return true; } };
const reduced = (): boolean => typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

interface BootState {
  enabled: boolean;
  phase: BootPhase;
  setEnabled(on: boolean): void;
  setPhase(p: BootPhase): void;
}

export const useBoot = create<BootState>((set) => {
  const enabled = read();
  return {
    enabled,
    phase: enabled && !reduced() ? 'wait' : 'done',
    setEnabled: (on) => {
      set({ enabled: on });
      try { localStorage.setItem(BOOT_KEY, on ? 'on' : 'off'); } catch { /* private window */ }
    },
    setPhase: (phase) => set({ phase }),
  };
});
