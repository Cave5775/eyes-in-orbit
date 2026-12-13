import type { KvStore } from './types';

/**
 * A view of a store that remembers whether its last write failed (`writeError`, cleared by the next write that succeeds). One place
 * for every caller, so the popup's "writes are failing" state needs no per-caller handling.
 */
export interface WatchedKv extends KvStore {
  readonly writeError: string | undefined;
}

export function watchWrites(inner: KvStore): WatchedKv {
  let failing: string | undefined;
  const guard = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    try {
      const r = await fn(...a);
      failing = undefined;
      return r;
    } catch (err) {
      failing = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      throw err;
    }
  };
  return {
    get: (k) => inner.get(k),
    list: (p) => inner.list(p),
    getBlob: (k, now) => inner.getBlob(k, now),
    blobInfo: (k) => inner.blobInfo(k),
    blobStats: (p) => inner.blobStats(p),
    trimBlobs: (p, m) => inner.trimBlobs(p, m),
    prune: (a, n, k) => inner.prune(a, n, k),
    put: guard((k: string, v: unknown, t: number, f?: number) => inner.put(k, v, t, f)),
    putBlob: guard((k: string, d: Uint8Array, t: number, f?: number) => inner.putBlob(k, d, t, f)),
    delete: guard((k: string) => inner.delete(k)),
    deleteBlob: guard((k: string) => inner.deleteBlob(k)),
    touchBlob: guard((k: string, t: number, f?: number) => inner.touchBlob(k, t, f)),
    get writeError() { return failing; },
  };
}
