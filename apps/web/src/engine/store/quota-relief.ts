import { MPCORB_CHUNK_PREFIX, MPCORB_META_KEY, MPCORB_PENDING_KEY, mpcorbChunkKey, type StoredMeta } from '../connectors/minor-planets';
import { TEXTURE_PREFIX } from '../textures';
import { GIBS_TILE_PREFIX, MMGIS_TILE_PREFIX } from '../tiles';
import type { QuotaHook, QuotaInfo } from './idb-kv';
import { BLOB_TRIM_TARGET, type KvStore } from './types';

/** What a write is storing decides what it may evict: a lesser item never evicts a greater one. */
const rankOf = (key: string): number =>
  key.startsWith(GIBS_TILE_PREFIX) || key.startsWith(MMGIS_TILE_PREFIX) ? 0 : key.startsWith(TEXTURE_PREFIX) ? 1 : key.startsWith('mpcorb:') ? 2 : 3;

type Stage = { rank: number; run: (info: QuotaInfo) => Promise<boolean> };

export interface QuotaReliefOptions {
  /** the store to free space in (a getter: the store is opened after the hook is made) */
  store: () => KvStore;
  /** the stored minor-planet set changed (deleted), so the status sent to the page can be refreshed */
  onMinorPlanetsChanged?: () => void;
}

/** the generation a minor-planet key belongs to (a chunk row), or undefined */
const chunkGen = (key: string): number | undefined => {
  const m = key.startsWith(MPCORB_CHUNK_PREFIX) ? /^mpcorb:v1:g(\d+):chunk:\d+$/.exec(key) : null;
  return m ? Number(m[1]) : undefined;
};

/**
 * The hook for `IdbKv.onQuotaExceeded`: frees browser storage in a fixed order, one stage per call (the store calls it again when
 * the retry still fails, up to `MAX_RELIEF_STEPS` times): close-up tiles down to half, then to zero, then body textures, then the
 * stored minor-planet set. Stages that free nothing are skipped inside one call, so it returns true only when something was freed.
 *
 *  - never evicts what the failing write is itself storing: a tile write only frees tiles, a texture write tiles and textures, and a
 *    minor-planet write spares its own generation (the chunk rows and meta row of the generation being written)
 *  - single flight: writes that fail together share one run
 *  - cannot recurse: it only deletes and lists, never writes, so it never reaches the hook again
 *  - the minor-planet set goes meta row first, then its chunks, so a half-deleted set never reads as ready
 */
export function createQuotaRelief(opts: QuotaReliefOptions): QuotaHook {
  const { store, onMinorPlanetsChanged } = opts;
  let flight: Promise<boolean> | undefined;

  const tiles = (share: number): Stage['run'] => async () => {
    let freed = false;
    for (const prefix of [GIBS_TILE_PREFIX, MMGIS_TILE_PREFIX]) {
      const { bytes } = await store().blobStats(prefix);
      if (!bytes) continue;
      // trimBlobs deletes down to 90 % of the cap it is given
      if ((await store().trimBlobs(prefix, share === 0 ? 0 : Math.floor((bytes * share) / BLOB_TRIM_TARGET))) > 0) freed = true;
    }
    return freed;
  };

  const textures = async (): Promise<boolean> => {
    const { bytes } = await store().blobStats(TEXTURE_PREFIX);
    return bytes > 0 && (await store().trimBlobs(TEXTURE_PREFIX, 0)) > 0;
  };

  const dropGeneration = async (gen: number, chunks?: number): Promise<boolean> => {
    let freed = false;
    for (let k = 0; chunks === undefined ? await store().blobInfo(mpcorbChunkKey(gen, k)) : k < chunks; k++) {
      if (await store().blobInfo(mpcorbChunkKey(gen, k))) { await store().deleteBlob(mpcorbChunkKey(gen, k)); freed = true; }
    }
    return freed;
  };

  const minorPlanets = async (info: QuotaInfo): Promise<boolean> => {
    const kv = store();
    const meta = (await kv.get<StoredMeta>(MPCORB_META_KEY))?.value;
    const pending = (await kv.get<{ gen: number }>(MPCORB_PENDING_KEY))?.value;
    // the generation this write belongs to is spared: a chunk row names it, the meta commit and a renew belong to the pending one
    const own = chunkGen(info.key) ?? (info.key === MPCORB_META_KEY ? pending?.gen : undefined);
    let freed = false;
    if (meta && meta.gen !== own) {
      await kv.delete(MPCORB_META_KEY); // first: from here on the set no longer reads as ready
      freed = true;
      await dropGeneration(meta.gen, meta.chunks);
    }
    if (pending && pending.gen !== own && pending.gen !== meta?.gen) {
      freed = (await dropGeneration(pending.gen)) || freed; // an orphan of an earlier failed download
      await kv.delete(MPCORB_PENDING_KEY);
    }
    if (freed) onMinorPlanetsChanged?.();
    return freed;
  };

  const stages: Stage[] = [
    { rank: 0, run: tiles(0.5) },
    { rank: 0, run: tiles(0) },
    { rank: 1, run: textures },
    { rank: 2, run: minorPlanets },
  ];

  const relieve = async (info: QuotaInfo): Promise<boolean> => {
    const rank = rankOf(info.key);
    const eligible = stages.filter((s) => s.rank <= rank);
    let i = info.stage ?? 0;
    while (i < eligible.length) {
      const stage = eligible[i++];
      info.stage = i;
      try {
        if (await stage.run(info)) return true;
      } catch {
        // a stage that fails to delete frees nothing; the next one may still
      }
    }
    return false;
  };

  return (_err, info) => {
    // writes failing together share the run in flight; their retry sees the space it freed
    if (flight) return flight;
    const run = relieve(info).finally(() => { flight = undefined; });
    return (flight = run);
  };
}
