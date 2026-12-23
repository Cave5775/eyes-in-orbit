/**
 * First-use hints: one short sentence, shown because of what the person just did or is looking at. No tour and no steps. This is the
 * pure part: what each hint says, when it is relevant and which one may show. The store and the triggers are in state/hints.ts,
 * the chip in ui/Hint.tsx. A `[X]` in a text is a key, drawn as <kbd>.
 */

export const HINTS_KEY = 'eio.hints.v1';
/** A hint leaves by itself after this long (held while hovered or focused), and the next waits this long after it. */
export const SHOW_MS = 8_000;
export const GAP_MS = 20_000;

/** What the hints look at, as plain data (state/hints.ts reads it from the stores). Times are ms spent with nothing in the way. */
export interface HintFacts {
  /** since the page was first ready for a hint */
  readyMs: number;
  /** something is selected, and the camera can act on it (not in the first-person view) */
  selected: boolean;
  /** selections made since the page loaded */
  selections: number;
  /** Enter is free to go to the search field: focus is not on a control that takes it */
  enterFree: boolean;
  /** the selection is near a body's ground, so S has something to switch */
  nearGround: boolean;
  /** how long the clock has been off live */
  offLiveMs: number;
  floatingPanel: boolean;
  floatingVideo: boolean;
  /** how long three or more windows have been open */
  crowdedMs: number;
  /** a launch flag is coming up on the timeline */
  launchSoon: boolean;
  /** how many hints this browser has had */
  seenCount: number;
}

interface HintDef {
  text: string;
  /** what a touch-only device is told; null: not shown there (it is about a key) */
  touch: string | null;
  when(f: HintFacts): boolean;
}

const same = (text: string, when: HintDef['when']): HintDef => ({ text, touch: text, when });
const keys = (text: string, when: HintDef['when']): HintDef => ({ text, touch: null, when });

/** In order of preference: what answers the thing just done comes first, the general ones last. */
export const HINTS = {
  dock: { text: 'Drag to a side to dock. Hold [Shift] to keep floating.', touch: 'Drag it to a side of the screen to dock it.', when: (f) => f.floatingPanel },
  video: same('Video windows dock too: drag one to a side.', (f) => f.floatingVideo),
  live: same('Go live takes you back to now.', (f) => f.offLiveMs >= 3_000),
  frame: keys('Press [F] to frame your selection.', (f) => f.selected),
  search: keys('Press [Enter] to jump to search.', (f) => f.selections >= 2 && f.enterFree),
  level: keys('[S] switches between the level view and the globe view.', (f) => f.selected && f.nearGround),
  look: { text: 'Drag to turn the globe, scroll to zoom.', touch: 'Drag to turn the globe, pinch to zoom.', when: (f) => !f.selected && f.readyMs >= 12_000 },
  liftoff: {
    text: 'Click a launch flag on the timeline to reach liftoff.', touch: 'Tap a launch flag on the timeline to reach liftoff.',
    when: (f) => f.launchSoon && f.readyMs >= 25_000,
  },
  clear: keys('Press [Z] to clear the screen, again to restore.', (f) => f.crowdedMs >= 60_000),
  help: keys('Press [H] to see the scene controls.', (f) => f.seenCount >= 3),
} satisfies Record<string, HintDef>;

export type HintId = keyof typeof HINTS;
export const HINT_IDS = Object.keys(HINTS) as HintId[];

/** The sentence for this kind of device; null when the hint is not for it. */
export const hintText = (id: HintId, touch: boolean): string | null => (touch ? HINTS[id].touch : HINTS[id].text);
/** The text in pieces; the odd ones are key names. */
export const hintParts = (text: string): string[] => text.split(/\[([^\]]+)\]/);

/** The first hint that is relevant now, has not been seen and suits the device. */
export function chooseHint(facts: HintFacts, seen: readonly HintId[], touch: boolean): HintId | null {
  return HINT_IDS.find((id) => !seen.includes(id) && hintText(id, touch) !== null && HINTS[id].when(facts)) ?? null;
}

/** What is remembered: the switch and the hints already had. */
export interface HintMemory { off: boolean; seen: HintId[] }

/** Anything missing, garbled or unknown is dropped. */
export function parseHints(raw: string | null | undefined): HintMemory {
  try {
    const v = (raw ? JSON.parse(raw) : null) as { off?: unknown; seen?: unknown } | null;
    const seen = Array.isArray(v?.seen) ? v.seen : [];
    return { off: v?.off === true, seen: HINT_IDS.filter((id) => seen.includes(id)) };
  } catch {
    return { off: false, seen: [] };
  }
}
