import { useId, useState, type ReactNode } from 'react';
import { MenuIcon, type IconId } from './menu-icons';

/**
 * The tiles of the View and Settings menus: a real checkbox or radio laid invisibly over a drawn face, so keys, arrows and
 * screen readers behave natively. The explanation of a tile is its `aria-describedby`, and is shown in one fixed line at the
 * foot of the menu (TipLine) for the tile under the pointer, else the one in focus, else the one last changed (a touch screen
 * has only that).
 */
export interface Tip { label: string; hint: string }

export function useTips() {
  const [hover, setHover] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const [last, setLast] = useState<string>();
  return {
    key: hover ?? focus ?? last,
    changed: setLast,
    on: (key: string) => ({
      onPointerEnter: () => setHover(key),
      onPointerLeave: () => setHover(undefined),
      onFocus: () => setFocus(key),
      onBlur: () => setFocus(undefined),
    }),
  };
}
export type Tips = ReturnType<typeof useTips>;

export interface TileProps extends Tip {
  tips: Tips;
  checked: boolean;
  onChange(on: boolean): void;
  icon?: IconId;
  /** drawn in place of the icon (the skin previews) */
  art?: ReactNode;
  /** radios of one group share a name; a tile without one is a checkbox */
  name?: string;
  value?: string;
  /** shorter text for the face; `label` stays the accessible name and heads the explanation */
  short?: string;
  /** a warning stamped on the tile, to be seen before it is pressed */
  badge?: string;
  /** cannot be changed here; `hint` says why */
  disabled?: boolean;
}

export function Tile({ tips, label, hint, checked, onChange, icon, art, name, value, short, badge, disabled }: TileProps) {
  const id = useId();
  const on = tips.on(label);
  return (
    <label className={name ? 'tile choice' : 'tile'} onPointerEnter={on.onPointerEnter} onPointerLeave={on.onPointerLeave}>
      <input
        type={name ? 'radio' : 'checkbox'} name={name} value={value} checked={checked} disabled={disabled} aria-label={label} aria-describedby={id}
        onChange={(e) => { tips.changed(label); onChange(e.target.checked); }} onFocus={on.onFocus} onBlur={on.onBlur}
      />
      <span className="tile-face">
        <span className="tile-cap">{art ?? (icon && <MenuIcon id={icon} />)}</span>
        <span className="tile-name">{short ?? label}</span>
      </span>
      {badge && <span className="tile-badge" aria-hidden="true">{badge}</span>}
      <span id={id} hidden>{hint}</span>
    </label>
  );
}

/** A button that does something once, not a toggle. The wrapper keeps the explanation reachable while it is disabled. */
export function Action({ tips, label, hint, icon, disabled, onClick }: Tip & { tips: Tips; icon: IconId; disabled: boolean; onClick(): void }) {
  const id = useId();
  const on = tips.on(label);
  return (
    <span className="tile-action" onPointerEnter={on.onPointerEnter} onPointerLeave={on.onPointerLeave}>
      <button className="key" disabled={disabled} aria-describedby={id} onClick={() => { tips.changed(label); onClick(); }} onFocus={on.onFocus} onBlur={on.onBlur}>
        <MenuIcon id={icon} />{label}
      </button>
      <span id={id} hidden>{hint}</span>
    </span>
  );
}

export function Group({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <fieldset className="menu-group">
      <legend>{title}</legend>
      <div className={className ? `tiles ${className}` : 'tiles'}>{children}</div>
    </fieldset>
  );
}

/** The one line of explanation; its height is fixed so nothing moves. Hidden from screen readers, who have the descriptions. */
export function TipLine({ tip }: { tip: Tip | undefined }) {
  return (
    <div className="tile-tip" aria-hidden="true">
      <p>{tip ? <><b>{tip.label}.</b> {tip.hint}</> : 'Point at, tab to or press an item to see what it does.'}</p>
    </div>
  );
}
