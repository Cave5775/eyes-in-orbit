// Reading a response body with a size cap, for the handler and the collector. Runtime-neutral.
export class TooLarge extends Error {}

/** The whole body, or TooLarge once more than `max` bytes are declared or arrive (the sender may lie about or omit its length). */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const lenHeader = Number(res.headers.get('content-length'));
  if (lenHeader > max) {
    await res.body?.cancel().catch(() => {});
    throw new TooLarge('response too large');
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new TooLarge('response too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** A Retry-After (seconds or an HTTP date) as ms from `nowMs`, at most `maxMs`; nonsense (not a number or date, zero, negative) is undefined. */
export function retryAfterMs(v: string | null | undefined, nowMs: number, maxMs: number): number | undefined {
  const s = v?.trim();
  if (!s) return undefined;
  const ms = /^\d+$/.test(s) ? Number(s) * 1000 : Date.parse(s) - nowMs;
  return ms > 0 ? Math.min(ms, maxMs) : undefined;
}
