import { describe, expect, it } from 'vitest';
import { retryDelayMs } from '../src/lib/tile-image';

describe('failed tile retry', () => {
  it('waits 30 s after the first failure, doubles, and stops at 10 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000]);
    expect(retryDelayMs(0)).toBe(30_000);
  });
});
