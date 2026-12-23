// The relay's answer cache: a small injected interface plus an in-memory LRU default. Runtime-neutral (no Node APIs), so an
// edge host can plug a key-value store (Cloudflare KV, Deno KV, ...) behind the same two methods. Nothing is written to disk.
//
// What is stored is one complete, validated 200 answer of a rate-limited public API, keyed by method class + normalised
// upstream URL (+ body hash). Never a request header, never a credential, never CORS headers (those are added per request).

export interface CachedAnswer {
  status: number;
  /** content type of the stored body (the only upstream header that is kept) */
  contentType: string;
  body: Uint8Array;
  /** ms since epoch the upstream answered */
  storedAt: number;
  /** the entry is served as fresh until this time, afterwards only as a stale fallback */
  freshUntil: number;
}

export interface RelayCache {
  /** the entry, or undefined when there is none or it was kept past `keepMs`; a failure may throw (the relay treats it as a miss) */
  get(key: string): Promise<CachedAnswer | undefined>;
  /** store the entry and drop it `keepMs` after `storedAt`; false when the implementation refused an entry it cannot hold (too large), true when it is stored */
  put(key: string, entry: CachedAnswer, keepMs: number): Promise<boolean>;
}

export const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CACHE_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
/** bookkeeping charged per entry on top of its body and key */
const ENTRY_OVERHEAD = 256;

export interface MemoryCacheOptions {
  /** total bytes of bodies the cache may hold; the least recently used entries are dropped past it */
  maxBytes?: number;
  /** an entry larger than this is not stored */
  maxEntryBytes?: number;
  now?: () => number;
}

interface Slot {
  entry: CachedAnswer;
  size: number;
  dropAt: number;
}

export function createMemoryCache(opts: MemoryCacheOptions = {}): RelayCache & { readonly bytes: number; readonly size: number } {
  const maxBytes = opts.maxBytes ?? DEFAULT_CACHE_MAX_BYTES;
  const maxEntry = Math.min(opts.maxEntryBytes ?? DEFAULT_CACHE_MAX_ENTRY_BYTES, maxBytes);
  const now = opts.now ?? Date.now;
  // a Map iterates in insertion order: the first key is the least recently used (a read re-inserts)
  const slots = new Map<string, Slot>();
  let bytes = 0;

  const remove = (key: string): void => {
    const s = slots.get(key);
    if (!s) return;
    bytes -= s.size;
    slots.delete(key);
  };

  return {
    get bytes() {
      return bytes;
    },
    get size() {
      return slots.size;
    },
    async get(key) {
      const s = slots.get(key);
      if (!s) return undefined;
      if (s.dropAt <= now()) {
        remove(key);
        return undefined;
      }
      slots.delete(key);
      slots.set(key, s);
      return s.entry;
    },
    async put(key, entry, keepMs) {
      remove(key);
      const size = entry.body.byteLength + key.length + ENTRY_OVERHEAD;
      if (entry.body.byteLength > maxEntry || size > maxBytes) return false;
      slots.set(key, { entry, size, dropAt: entry.storedAt + keepMs });
      bytes += size;
      // expired entries first, then the least recently used
      if (bytes > maxBytes) {
        const t = now();
        for (const [k, s] of slots) if (s.dropAt <= t) remove(k);
      }
      for (const k of slots.keys()) {
        if (bytes <= maxBytes) break;
        remove(k);
      }
      return slots.has(key);
    },
  };
}
