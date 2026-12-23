import { useCallback, useEffect, useRef, useState } from 'react';
import { fmtUtc } from '../lib/format';
import {
  digitsOnly, offsetFields, offsetMs, parseOffsetFields, parseOffsetText, simTimeAt, type OffsetFields,
} from '../lib/time-offset';
import { SPEEDS, fmtRateLabel, signedRate, splitRate, type RatePref } from '../lib/time-rate';
import { clock } from '../state/runtime';
import { useStore } from '../state/store';
import { useDismiss, useSimNow } from './hooks';
import { Timeline } from './Timeline';

type FieldKey = 'days' | 'hours' | 'minutes' | 'seconds';
const FIELDS: { key: FieldKey; label: string; ph: string; max: number }[] = [
  { key: 'days', label: 'days', ph: 'dd', max: 5 },
  { key: 'hours', label: 'hours', ph: 'hh', max: 4 },
  { key: 'minutes', label: 'minutes', ph: 'mm', max: 4 },
  { key: 'seconds', label: 'seconds', ph: 'ss', max: 4 },
];

/** Field texts being edited; while this exists the live value never overwrites the inputs. */
type Edit = OffsetFields & { dirty: boolean };

/** The bar at the bottom: when. The clock, the offset from now, the transport and the timeline. */
export function TimeBar() {
  const snap = useStore((s) => s.clock);
  const now = useSimNow(200); // also re-renders the offset fields about 5 times a second
  const [pref, setPref] = useState<RatePref>({ speed: 1, reverse: false });
  const [edit, setEditState] = useState<Edit | null>(null);
  // the ref is the source of truth so that Enter followed by blur cannot commit twice
  const editRef = useRef<Edit | null>(null);
  const setEdit = (e: Edit | null) => { editRef.current = e; setEditState(e); };

  const live = snap.mode === 'live';
  const paused = snap.mode === 'paused';
  // speed and direction: the clock's own while it runs, the last chosen one while live or paused
  const cur = snap.mode === 'scrubbed' ? splitRate(snap.rate, pref) : pref;
  useEffect(() => {
    if (snap.mode === 'scrubbed') setPref((p) => (p.speed === Math.abs(snap.rate) && p.reverse === snap.rate < 0 ? p : splitRate(snap.rate, p)));
  }, [snap.mode, snap.rate]);

  // both reads in one go, so the offset does not jitter with the 200 ms refresh
  const wallNow = Date.now();
  const liveOffset = offsetMs(clock.now(), wallNow);
  const shown: OffsetFields = edit ?? offsetFields(liveOffset);

  const commit = () => {
    const e = editRef.current;
    setEdit(null);
    if (!e || !e.dirty) return;
    const off = parseOffsetFields(e);
    const s = clock.snapshot();
    if (s.mode === 'live') {
      if (off !== 0) clock.seek(simTimeAt(Date.now(), off), 1);
    } else clock.seek(simTimeAt(Date.now(), off), s.mode === 'paused' ? 0 : s.rate);
  };

  const flipSign = () => {
    const e = editRef.current ?? { ...offsetFields(offsetMs(clock.now(), Date.now())), dirty: false };
    const next: Edit = { ...e, sign: e.sign === 1 ? -1 : 1, dirty: true };
    setEdit(next);
    if (parseOffsetFields(next) !== 0) commit(); // a non-zero offset flips straight away
  };

  const onField = (key: FieldKey, max: number, text: string) => {
    const base: Edit = editRef.current ?? { ...offsetFields(offsetMs(clock.now(), Date.now())), dirty: false };
    if (text.includes(':')) {
      const ms = parseOffsetText(text.replace(/\s/g, ''));
      if (ms !== null) { setEdit({ ...offsetFields(ms), dirty: true }); return; }
    }
    const sign = text.includes('-') || text.includes('−') ? -1 : text.includes('+') ? 1 : base.sign;
    setEdit({ ...base, sign, [key]: digitsOnly(text, max), dirty: true });
  };

  const choosePlay = () => (paused ? clock.seek(clock.now(), signedRate(cur.speed, cur.reverse)) : clock.pause());
  const chooseSpeed = (speed: number) => {
    setPref({ speed, reverse: cur.reverse });
    if (live && speed === 1 && !cur.reverse) return; // already x1
    if (paused) clock.seek(clock.now(), signedRate(speed, cur.reverse));
    else clock.setRate(signedRate(speed, cur.reverse));
  };
  const toggleRewind = () => {
    const reverse = !cur.reverse;
    setPref({ speed: cur.speed, reverse });
    if (!paused) clock.setRate(signedRate(cur.speed, reverse)); // paused: only the direction PLAY will use changes
  };
  const goLive = () => {
    setPref({ speed: 1, reverse: false });
    setEdit(null);
    clock.goLive();
  };

  // narrow windows: the speeds and the offset in a popover over the bar (styles.css hides their places in it)
  const [rates, setRates] = useState(false);
  const rateRoot = useRef<HTMLDivElement>(null);
  const rateButton = useRef<HTMLButtonElement>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  // closing keeps what was typed (the field may not get a blur), Esc drops it: this listener is added before useDismiss's
  useEffect(() => {
    if (!rates) return;
    const drop = (e: KeyboardEvent) => { if (e.key === 'Escape') { editRef.current = null; setEditState(null); } };
    window.addEventListener('keydown', drop, true);
    return () => window.removeEventListener('keydown', drop, true);
  }, [rates]);
  const closeRates = useCallback(() => { commitRef.current(); setRates(false); }, []);
  useDismiss(rates, rateRoot, closeRates, rateButton);

  const modeLabel = fmtRateLabel(snap.mode, snap.rate);
  const rewinding = !live && cur.reverse;
  const [utcDate, utcTime] = fmtUtc(now).split(' ');

  /** offset from now: T+dd:hh:mm:ss, editable in place */
  const offset = (
    <div
      className={edit ? 'offset editing' : 'offset'} role="group" aria-label="Offset from now"
      title="Simulation time relative to now, +/-dd:hh:mm:ss. Type a value and press Enter (or leave the field) to jump there"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commit(); }}>
      <span className="offset-t" aria-hidden="true">T</span>
      <button className="sign" type="button" onClick={flipSign} aria-label={shown.sign < 0 ? 'Behind now (click for ahead)' : 'Ahead of now (click for behind)'}>
        {shown.sign < 0 ? '−' : '+'}
      </button>
      {FIELDS.map((f, i) => (
        <span key={f.key} className="tf-wrap">
          {i > 0 && <i>{i === 1 ? 'd' : ':'}</i>}
          <input
            className={`tf tf-${f.key}`} type="text" inputMode="numeric" autoComplete="off" spellCheck={false}
            value={shown[f.key]} placeholder={f.ph} aria-label={`Offset from now, ${f.label}`} title={f.label}
            onFocus={(e) => {
              // freeze the display for as long as a field has focus
              if (!editRef.current) setEdit({ ...offsetFields(offsetMs(clock.now(), Date.now())), dirty: false });
              e.target.select();
            }}
            onChange={(e) => onField(f.key, f.max, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { commit(); e.currentTarget.blur(); }
              else if (e.key === 'Escape') { setEdit(null); e.currentTarget.blur(); }
            }}
          />
        </span>
      ))}
    </div>
  );
  const speeds = (
    <div className="speeds" role="group" aria-label="Speed">
      {SPEEDS.map((r) => (
        <button key={r} className={!live && cur.speed === r ? 'key on' : 'key'} aria-pressed={!live && cur.speed === r} onClick={() => chooseSpeed(r)} title={`${r} s of simulation time per real second`}>
          ×{r}
        </button>
      ))}
    </div>
  );

  return (
    <footer className="timebar">
      <div className="clock" aria-label="Simulation time, UTC">
        <span className="utc"><span className="utc-time">{utcTime}</span><small className="utc-zone">UTC</small></span>
        <span className="utc-date">{utcDate}</span>
      </div>

      {offset}

      <div className="transport" role="group" aria-label="Time">
        <button className={live ? 'key on live' : 'key'} onClick={goLive} aria-pressed={live} title="Real time at ×1">
          <i className="live-dot" aria-hidden="true" />{live ? 'Live' : 'Go live'}
        </button>
        <span className={`mode ${live ? 'ok' : paused ? 'warn' : ''}`} title={live ? 'Real time' : paused ? 'Time is stopped' : rewinding ? 'Time runs backwards' : 'Time runs forwards'}>
          {live ? '' : modeLabel}
        </span>
        <button className="key" onClick={choosePlay} aria-label={paused ? 'Play' : 'Pause'} title={paused ? 'Resume at the chosen speed and direction' : 'Stop time'}>
          {paused
            ? <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1v8l7-4z" fill="currentColor" /></svg>
            : <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1h2v8H2zM6 1h2v8H6z" fill="currentColor" /></svg>}
        </button>
        <button
          className={rewinding ? 'key on warn' : 'key'} aria-pressed={rewinding} onClick={toggleRewind} aria-label="Rewind"
          title="Rewind: run time backwards at the selected speed (click again for forwards)">
          <svg width="12" height="10" viewBox="0 0 12 10" aria-hidden="true"><path d="M6 1v8L1 5zM11 1v8L6 5z" fill="currentColor" /></svg>
        </button>
        {speeds}
        <div className="rate" ref={rateRoot}>
          <button
            ref={rateButton} className={rates ? 'key on' : 'key'} onClick={() => (rates ? closeRates() : setRates(true))}
            aria-expanded={rates} aria-haspopup="dialog" aria-label={`Speed and time offset (speed ×${cur.speed})`} title="Speed and offset from now">
            ×{cur.speed}
          </button>
          {rates && (
            <div className="popover rate-pop" role="dialog" aria-label="Speed and time offset">
              {speeds}
              {offset}
            </div>
          )}
        </div>
      </div>

      <Timeline />
    </footer>
  );
}
