import { describe, expect, it } from 'vitest';
import { GAP_MS, HINTS, HINTS_KEY, HINT_IDS, SHOW_MS, chooseHint, hintParts, hintText, parseHints, type HintFacts } from '../src/lib/hints';
import { createHintStore } from '../src/state/hints';

const facts = (over: Partial<HintFacts> = {}): HintFacts => ({
  readyMs: 0, selected: false, selections: 0, enterFree: true, nearGround: false, offLiveMs: 0, floatingPanel: false, floatingVideo: false,
  crowdedMs: 0, launchSoon: false, seenCount: 0, ...over,
});
const selected = facts({ selected: true, selections: 1 });
const clear = { blocked: false, touch: false };

function setup(stored?: string) {
  const data = new Map<string, string>(stored === undefined ? [] : [[HINTS_KEY, stored]]);
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  const time = { t: 1_000_000 };
  const store = createHintStore(storage, () => time.t);
  return { data, storage, time, store, s: () => store.getState() };
}

describe('hint texts and choice', () => {
  it('is one short sentence each, with keys marked', () => {
    for (const id of HINT_IDS) for (const text of [HINTS[id].text, HINTS[id].touch]) if (text) expect(text.replace(/[[\]]/g, '').split(' ').length, id).toBeLessThanOrEqual(12);
    expect(hintParts('Press [F] to frame.')).toEqual(['Press ', 'F', ' to frame.']);
  });

  it('shows nothing until something is relevant, and prefers what answers the last action', () => {
    expect(chooseHint(facts(), [], false)).toBeNull();
    expect(chooseHint(facts({ readyMs: 12_000 }), [], false)).toBe('look');
    expect(chooseHint(facts({ selected: true, floatingPanel: true }), [], false)).toBe('dock');
    expect(chooseHint(facts({ selected: true, selections: 2 }), ['frame'], false)).toBe('search');
    expect(chooseHint(facts({ selected: true, selections: 2, enterFree: false }), ['frame'], false)).toBeNull();
    expect(chooseHint(facts({ seenCount: 3 }), [], false)).toBe('help');
  });

  it('never tells a touch-only device about a key', () => {
    for (const id of HINT_IDS) expect(hintText(id, true) ?? '', id).not.toContain('[');
    expect(chooseHint(facts({ selected: true, selections: 3, nearGround: true, crowdedMs: 1e6, seenCount: 5 }), [], true)).toBeNull();
    expect(hintText('look', true)).toContain('pinch');
  });
});

describe('hint store', () => {
  it('shows each hint once, remembered in the one key from the moment it is up', () => {
    const { data, storage, time, s } = setup();
    s().update(selected, clear);
    expect(s().current).toBe('frame');
    expect(JSON.parse(data.get(HINTS_KEY)!)).toEqual({ off: false, seen: ['frame'] });
    time.t += SHOW_MS;
    s().update(selected, clear);
    expect(s().current).toBeNull();
    time.t += GAP_MS;
    s().update(selected, clear);
    expect(s().current).toBeNull();
    const again = createHintStore(storage, () => time.t);
    again.getState().update(selected, clear);
    expect(again.getState().current).toBeNull();
  });

  it('keeps a quiet gap, and shows a waiting hint only if it is still relevant', () => {
    const { time, s } = setup();
    s().update(selected, clear);
    s().dismiss();
    const next = facts({ selected: true, selections: 2 });
    time.t += GAP_MS - 1;
    s().update(next, clear);
    expect(s().current).toBeNull();
    time.t += 1;
    s().update(facts(), clear);
    expect(s().current).toBeNull();
    s().update(next, clear);
    expect(s().current).toBe('search');
  });

  it('stands the time still while hovered or focused', () => {
    const { time, s } = setup();
    s().update(selected, clear);
    time.t += SHOW_MS - 3_000;
    s().hold(true);
    time.t += 60_000;
    s().update(selected, clear);
    expect(s().current).toBe('frame');
    s().hold(false);
    time.t += 3_000;
    s().update(selected, clear);
    expect(s().current).toBeNull();
  });

  it('shows nothing while something is in the way, and takes down the one that is up', () => {
    const { s } = setup();
    s().update(selected, { blocked: true, touch: false });
    expect(s().current).toBeNull();
    expect(s().seen).toEqual([]);
    s().update(selected, clear);
    s().update(selected, { blocked: true, touch: false });
    expect(s().current).toBeNull();
  });

  it('marks what the person already does as learned, without showing it, and closes it if it is up', () => {
    const { time, s } = setup();
    s().learn('frame');
    s().update(selected, clear);
    expect(s().current).toBeNull();
    expect(s().seen).toEqual(['frame']);
    s().update(facts({ offLiveMs: 5_000 }), clear);
    expect(s().current).toBe('live');
    s().learn('live');
    expect(s().current).toBeNull();
    time.t += GAP_MS;
    s().update(facts({ offLiveMs: 5_000 }), clear);
    expect(s().current).toBeNull();
  });

  it('works when storage is blocked, for as long as the page lasts', () => {
    const boom = () => { throw new Error('blocked'); };
    const store = createHintStore({ getItem: boom, setItem: boom }, () => 0);
    store.getState().update(selected, clear);
    expect(store.getState().current).toBe('frame');
    store.getState().dismiss();
    store.getState().reset();
    store.getState().setOn(false);
    expect(store.getState().on).toBe(false);
    expect(createHintStore(null).getState().on).toBe(true);
  });

  it('reads garbled storage as a new browser and drops what it does not know', () => {
    for (const raw of ['{', '7', 'null', '[]', '{"seen":"frame","off":"yes"}']) expect(parseHints(raw), raw).toEqual({ off: false, seen: [] });
    expect(parseHints('{"off":true,"seen":["frame","nonsense",3]}')).toEqual({ off: true, seen: ['frame'] });
    const { s } = setup('{"seen":');
    s().update(selected, clear);
    expect(s().current).toBe('frame');
  });

  it('follows the switch, which is remembered', () => {
    const { storage, s } = setup();
    s().update(selected, clear);
    s().setOn(false);
    expect(s().current).toBeNull();
    const again = createHintStore(storage);
    expect(again.getState().on).toBe(false);
    again.getState().update(facts({ offLiveMs: 5_000 }), clear);
    expect(again.getState().current).toBeNull();
  });

  it('Show again clears the progress and the gap', () => {
    const { data, s } = setup();
    s().update(selected, clear);
    s().reset();
    expect(JSON.parse(data.get(HINTS_KEY)!)).toEqual({ off: false, seen: [] });
    s().update(selected, clear);
    expect(s().current).toBe('frame');
  });
});
