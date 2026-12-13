import { describe, expect, it, vi } from 'vitest';
import { requestPersistentStorage } from '../src/lib/persist-storage';
import { describeStorage, fmtStorageBytes } from '../src/lib/storage-line';

describe('storage line', () => {
  it('writes sizes compactly', () => {
    expect(fmtStorageBytes(0)).toBe('0 B');
    expect(fmtStorageBytes(1234)).toBe('1.2 kB');
    expect(fmtStorageBytes(70_000_000)).toBe('70 MB');
    expect(fmtStorageBytes(4.2e9)).toBe('4.2 GB');
  });

  it('says usage of quota and whether the browser keeps it', () => {
    expect(describeStorage(undefined)).toBeUndefined();
    expect(describeStorage({ persistent: true, persisted: true, usageBytes: 12_300_000, quotaBytes: 4.2e9 })).toMatchObject({ text: '12 MB of 4.2 GB used, kept', tone: 'ok' });
    const l = describeStorage({ persistent: true, persisted: false, usageBytes: 5, quotaBytes: 1000 })!;
    expect(l.text).toContain('may be cleared by the browser');
    expect(l.tone).toBe('warn');
    expect(l.warning).toBeUndefined();
  });

  it('warns when the store is memory only or writes are failing', () => {
    const mem = describeStorage({ persistent: false, error: 'blocked' })!;
    expect(mem.tone).toBe('bad');
    expect(mem.warning).toMatch(/memory only/i);
    expect(mem.title).toContain('blocked');
    const failing = describeStorage({ persistent: true, persisted: true, error: 'QuotaExceededError' })!;
    expect(failing.tone).toBe('bad');
    expect(failing.warning).toMatch(/writes are failing/i);
  });
});

describe('requestPersistentStorage', () => {
  it('asks once, skips when already persisted, never throws', async () => {
    const persist = vi.fn(async () => true);
    expect(await requestPersistentStorage({ persist, persisted: async () => false })).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    persist.mockClear();
    expect(await requestPersistentStorage({ persist, persisted: async () => true })).toBe(true);
    expect(persist).not.toHaveBeenCalled();
    expect(await requestPersistentStorage({ persist: async () => { throw new TypeError('x'); } })).toBe(false);
    expect(await requestPersistentStorage({ persisted: async () => false })).toBe(false); // a worker-like object without persist
    expect(await requestPersistentStorage(undefined)).toBe(false);
  });
});
