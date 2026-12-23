import { useEffect, useRef, useState } from 'react';
import { hintParts, hintText, type HintId } from '../lib/hints';
import { startHints, touchOnly, useHints } from '../state/hints';
import { useWorkspace } from '../state/workspace';

const LEAVE_MS = 180;

/**
 * The hint chip: at the top of the part of the scene no window covers, under the camera tools. It takes no focus; its sentence is
 * in a live region that stays in the page, so a new one is announced politely. Esc keeps its meaning in the app.
 */
export function Hint() {
  const current = useHints((s) => s.current);
  const room = useWorkspace((s) => s.stage ?? s.open);
  const [shown, setShown] = useState<HintId | null>(null); // stays for the length of the fade
  const held = useRef({ over: false, focus: false });
  const hold = (part: 'over' | 'focus', on: boolean) => {
    held.current[part] = on;
    useHints.getState().hold(held.current.over || held.current.focus);
  };

  useEffect(() => startHints(), []);
  useEffect(() => {
    if (current) {
      held.current = { over: false, focus: false };
      setShown(current);
      return;
    }
    const t = setTimeout(() => setShown(null), LEAVE_MS);
    return () => clearTimeout(t);
  }, [current]);

  const text = shown ? hintText(shown, touchOnly()) : null;
  return (
    <div className="hint-slot" style={room ? { left: room.x, top: room.y, width: room.w } : undefined}>
      <div
        className={text ? (current ? 'hint' : 'hint leaving') : 'hint empty'}
        onPointerEnter={() => hold('over', true)} onPointerLeave={() => hold('over', false)}
        onFocus={() => hold('focus', true)} onBlur={() => hold('focus', false)}>
        <p role="status" aria-live="polite">
          {text && hintParts(text).map((part, i) => (i % 2 ? <kbd key={i}>{part}</kbd> : part))}
        </p>
        {text && <button type="button" className="hint-close" aria-label="Dismiss hint" title="Dismiss" onClick={() => useHints.getState().dismiss()}>×</button>}
      </div>
    </div>
  );
}
