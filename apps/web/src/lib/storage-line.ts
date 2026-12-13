import type { StorageInfo } from '../api/types';

export interface StorageLine {
  /** usage of quota, "kept" or "may be cleared by the browser" (empty parts are left out) */
  text: string;
  /** a clear warning (memory only, writes failing), or undefined when all is well */
  warning?: string;
  tone: 'ok' | 'warn' | 'bad';
  /** the longer explanation for a tooltip */
  title: string;
}

/** 1 kB = 1000 bytes, one decimal below 10 (the way the rest of the app writes sizes). */
export function fmtStorageBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${i === 0 || v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

/** The one compact line of the Data streams popup about browser storage; undefined while the engine has not reported any. */
export function describeStorage(s: StorageInfo | undefined): StorageLine | undefined {
  if (!s) return undefined;
  const usage = s.usageBytes !== undefined && s.quotaBytes
    ? `${fmtStorageBytes(s.usageBytes)} of ${fmtStorageBytes(s.quotaBytes)} used`
    : s.usageBytes !== undefined ? `${fmtStorageBytes(s.usageBytes)} used` : undefined;
  if (!s.persistent) {
    return {
      text: usage ?? 'memory only', tone: 'bad',
      warning: 'Memory only: nothing is saved, a reload starts empty',
      title: `Browser storage could not be opened${s.error ? ` (${s.error})` : ''}, so downloads, limits and saved logins live in memory only.`,
    };
  }
  if (s.error) {
    return {
      text: usage ?? 'storage', tone: 'bad',
      warning: 'Storage writes are failing: new data is not saved',
      title: `The browser refused a write (${s.error}). Requests keep their limits inside this tab, and the engine frees cached tiles and orbits when the browser is full.`,
    };
  }
  const kept = s.persisted === true ? 'kept' : s.persisted === false ? 'may be cleared by the browser' : undefined;
  return {
    text: [usage, kept].filter(Boolean).join(', ') || 'browser storage', tone: s.persisted === false ? 'warn' : 'ok',
    title: s.persisted === false
      ? 'The browser has not promised to keep this data: it may clear cached downloads and saved logins when space runs short.'
      : 'Cached downloads and saved logins live in this browser.',
  };
}
