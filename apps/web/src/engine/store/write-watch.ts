import type { KvStore } from './types';

/**
 * A view of a store that remembers which writes failed (`writeError`). One place for every caller, so the popup's "writes are
 * failing" state needs no per-caller handling. A failure is remembered per key class (the part of the key before the first `:`,
 * `limit`, `gibs-tile`, `credential`, ...) and cleared only by a successful put or putBlob of the same class: deletes, relief
 * work and writes of other classes do not hide it.
 */
export interface WatchedKv extends KvStore {
  readonly writeError: string | undefined;
}

const classOf = (key: string): string => key.split(':', 1)[0];

export function watchWrites(inner: KvStore): WatchedKv {
  const failing = new Map<string, string>();
  const guard = <A extends [string, ...unknown[]], R>(fn: (...a: A) => Promise<R>, clears: boolean) => async (...a: A): Promise<R> => {
    const cls = classOf(a[0]);
    try {
      const r = await fn(...a);
      if (clears) failing.delete(cls);
      return r;
    } catch (err) {
      failing.delete(cls); // newest last
      failing.set(cls, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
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
    put: guard((k: string, v: unknown, t: number, f?: number) => inner.put(k, v, t, f), true),
    putBlob: guard((k: string, d: Uint8Array, t: number, f?: number) => inner.putBlob(k, d, t, f), true),
    delete: guard((k: string) => inner.delete(k), false),
    deleteBlob: guard((k: string) => inner.deleteBlob(k), false),
    touchBlob: guard((k: string, t: number, f?: number) => inner.touchBlob(k, t, f), false),
    get writeError() { return [...failing.values()].at(-1); },
  };
}
