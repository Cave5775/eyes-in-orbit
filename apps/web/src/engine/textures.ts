import { LimitedError, type Limiter } from './net/limiter';
import { guardedFetch } from './net/guarded-fetch';
import { isFresh, type KvStore } from './store';

/**
 * Surface maps of the bodies, streamed by the browser instead of downloaded at dev time. This is the one place that says where each
 * body's map comes from (source, licence, layer, size). A map is requested through the request limiter the first time a body needs it
 * (`TextureService.get`, behind the Api's `bodyTexture`), kept as the JPEG bytes the host sent in ONE blob row `texture:v1:<BODY>`
 * (no second copy, no re-encoding) and served from there for 180 days; the page decodes the bytes (`createImageBitmap`) into a
 * GPU texture. A failed request leaves the body's procedural look: the limiter's blocks and backoff decide when asking is possible
 * again, and a body that just failed is not asked for again for `FAILED_RETRY_MS` even by a caller that keeps trying.
 *
 * Every host below answers `Access-Control-Allow-Origin: *` (measured 2026-12-03), so the calls are direct.
 */

/** the maps do not change: keep them for half a year, then refresh lazily (a failed refresh serves the old bytes) */
export const TEXTURE_TTL_MS = 180 * 86_400_000;
/** after a failed attempt for a body, no new attempt for this long (on top of the limiter's blocks) */
export const FAILED_RETRY_MS = 10 * 60_000;
/** one map download may take this long (the Earth's is 3 MB) */
const DOWNLOAD_TIMEOUT_MS = 90_000;
/** a caller may sit out a spacing gap this long: a body list of maps is a queue, not a failure */
const QUEUE_WAIT_MS = 60_000;

export const TEXTURE_PREFIX = 'texture:v1:';
export const textureKey = (bodyId: string): string => `${TEXTURE_PREFIX}${bodyId}`;

export interface TextureSource {
  /** the limiter source (`net/limits.ts`) every attempt counts against */
  source: string;
  /** tried in order; the first answer that is a big enough JPEG wins */
  urls: readonly string[];
  /** a smaller file than this, or a narrower image, is a preview or an error page, not the map */
  minBytes: number;
  minWidth: number;
  /**
   * A small stand-in for a map that is slow to come (`TextureService.preview`): one request, never stored. Only asked for while the real
   * map is not stored yet, i.e. on the first run, so the one stored copy stays the only copy.
   */
  preview?: { url: string; minBytes: number; minWidth: number };
}

// ---------------------------------------------------------------------------------------------------------------- the sources

/**
 * USGS Astrogeology WMS GetMap URL for the whole globe of `layer` in map file `mapFile` (simple cylindrical, -180..180 east,
 * 90 S..90 N) at `width` x `width / 2` px. Layers are declared in the IAU 2015 planetocentric system, east-positive, and the
 * box -180..180 returns the prime meridian at the centre column with east to the right (lib/body-textures.ts `centred-east`).
 */
export function usgsUrl(mapFile: string, layer: string, width: number): string {
  const q = new URLSearchParams({
    map: `/maps/${mapFile}`, SERVICE: 'WMS', VERSION: '1.1.1', REQUEST: 'GetMap', LAYERS: layer,
    STYLES: '', FORMAT: 'image/jpeg', SRS: 'EPSG:4326', BBOX: '-180,-90,180,90', WIDTH: String(width), HEIGHT: String(width / 2),
  });
  return `https://planetarymaps.usgs.gov/cgi-bin/mapserv?${q}`;
}

/**
 * The Earth's base map: NASA GIBS WMS, layer "Blue Marble: shaded relief and bathymetry" (500 m per pixel native), the same service
 * and layer as the streamed close-up tiles (lib/earth-detail.ts), so the colours match. One GetMap of the whole globe in the
 * plain equirectangular grid (EPSG:4326, -180..180, 90 S..90 N): the server answers 8192 x 4096 in one request (about 3 MB, 4.9 km per
 * pixel; measured 2026-12-03, no size cap met), so nothing is stitched. It replaces the NASA "dynamicimage" URL, which served a
 * small rendition stretched to 8192 px. NASA imagery is free to use (NASA media usage guidelines; credit NASA GIBS / Blue Marble, NASA Earth Observatory).
 */
export const GIBS_WMS = 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi';
export const GIBS_BASEMAP_LAYER = 'BlueMarble_ShadedRelief_Bathymetry';
export const EARTH_MAP_WIDTH = 8192;

export const EARTH_PREVIEW_WIDTH = 2048;

export function gibsBaseMapUrl(width = EARTH_MAP_WIDTH): string {
  const q = new URLSearchParams({
    SERVICE: 'WMS', REQUEST: 'GetMap', VERSION: '1.1.1', LAYERS: GIBS_BASEMAP_LAYER, STYLES: '', FORMAT: 'image/jpeg',
    SRS: 'EPSG:4326', WIDTH: String(width), HEIGHT: String(width / 2), BBOX: '-180,-90,180,90',
  });
  return `${GIBS_WMS}?${q.toString()}`;
}

/**
 * USGS planetary WMS maps (planetarymaps.usgs.gov, one map file per body; GetCapabilities lists the layers). Free, no key, US
 * government work; the service states no access constraints and asks for credit to USGS Astrogeology and the mission. Requested at
 * 2048 x 1024 (a map is only loaded while the body's disc is big, and 2048 px is about one texel per screen pixel for a full-screen
 * globe): about 11 MB of video memory each with mipmaps, 0.15 to 0.65 MB sent. Coverage gaps (Pluto's and Triton's unimaged parts,
 * the poles of the Galileo mosaics) are black or white in the source and stay so. A layer ladder tries the next layer name if one is
 * refused. Verified by download 2026-11-16 against known features (Io: Pele at 105 E; Callisto: Valhalla at 56 W): Mercury, Venus,
 * Io, Callisto, Titan, Rhea, Ceres, Pluto, Triton; the others (Europa, Ganymede, Mimas, Enceladus, Tethys, Dione, Iapetus, Charon)
 * use the same service and conventions and were checked in GetCapabilities only.
 */
const usgs = (mapFile: string, layers: readonly string[], minBytes = 60_000): TextureSource => ({
  source: 'usgs-maps', urls: layers.map((l) => usgsUrl(mapFile, l, 2048)), minBytes, minWidth: 1500,
});

/**
 * Viking Mars Digital Image Mosaic 2.1 (231 m/px, colourised by NASA Ames) from the same USGS service. East-positive, centred on the
 * prime meridian, so it is the Moon's and the Earth's layout. The server refuses sizes above 4096 px (an XML error, not a JPEG), so
 * the ladder is 4096 x 2048 (about 1.5 MB), then 2048 x 1024.
 */
const MARS: TextureSource = {
  source: 'usgs-maps', urls: [4096, 2048].map((w) => usgsUrl('mars/mars_simp_cyl.map', 'MDIM21_color', w)), minBytes: 100_000, minWidth: 2000,
};

/**
 * Jupiter: Cassini narrow-angle cylindrical colour map of December 2000 (NASA/JPL/Space Science Institute, PIA07782; 36 images, 120 km
 * smallest features), 3601 x 1801 px, public domain NASA imagery (credit NASA/JPL/SSI), via the Wikimedia Commons copy that is the
 * clean map (NASA's own full-size JPEG carries a title and a labelled grid). Planetocentric latitude, longitude 0 at the centre and
 * increasing to the left (west-positive, System III), so east is to the right like every other map here. Jupiter has no surface: the
 * clouds are a 2000 snapshot and the centre meridian is nominal (the IAU prime meridian). The Commons URL is the stable original
 * file (a redirect through Special:FilePath is the second rung). No equivalent clear-licence map exists for Saturn, Uranus or
 * Neptune (see docs/models.md), which keep the banded look.
 */
const JUPITER: TextureSource = {
  source: 'wikimedia-upload', minBytes: 100_000, minWidth: 3000,
  urls: [
    'https://upload.wikimedia.org/wikipedia/commons/1/1e/Jupiter_Cylindrical_Map_-_Dec_2000_PIA07782.jpg',
    'https://commons.wikimedia.org/wiki/Special:FilePath/Jupiter_Cylindrical_Map_-_Dec_2000_PIA07782.jpg',
  ],
};

/** The table, by registry body id (`MARS`, `IO`, ...; `EARTH` and `MOON` too). `lib/body-textures.ts` says how each map is laid out and when the scene asks for it. */
export const TEXTURE_SOURCES: Readonly<Record<string, TextureSource>> = {
  // the 8192 render takes about 20 s: a 2048 x 1024 one of the same request (about 0.4 MB) fills the wait on a first run
  EARTH: { source: 'gibs-basemap', urls: [gibsBaseMapUrl()], minBytes: 1_000_000, minWidth: 8000, preview: { url: gibsBaseMapUrl(EARTH_PREVIEW_WIDTH), minBytes: 100_000, minWidth: 2000 } },
  // three.js example texture of the Moon (equirectangular, from NASA LRO imagery), 1024 px
  MOON: { source: 'threejs', urls: ['https://threejs.org/examples/textures/planets/moon_1024.jpg'], minBytes: 50_000, minWidth: 1000 },
  MARS,
  JUPITER,
  MERCURY: usgs('mercury/mercury_simp_cyl.map', ['MESSENGER', 'MESSENGER_v8']), // MESSENGER MDIS global mosaic, 166 m/px native, greyscale
  VENUS: usgs('venus/venus_simp_cyl.map', ['MAGELLAN_color', 'MAGELLAN_topography']), // Magellan radar, colourised; Venus' surface under the clouds
  IO: usgs('jupiter/io_simp_cyl.map', ['SSI_VGR_color', 'SSI_color']),
  EUROPA: usgs('jupiter/europa_simp_cyl.map', ['GALILEO_VOYAGER']),
  GANYMEDE: usgs('jupiter/ganymede_simp_cyl.map', ['GALILEO_VOYAGER']),
  CALLISTO: usgs('jupiter/callisto_simp_cyl.map', ['GALILEO_VOYAGER']),
  MIMAS: usgs('saturn/mimas_simp_cyl.map', ['CASSINI_VOYAGER', 'CASSINI_MIMAS_MOSAIC']),
  ENCELADUS: usgs('saturn/enceladus_simp_cyl.map', ['CASSINI', 'CASSINI_100m']),
  TETHYS: usgs('saturn/tethys_simp_cyl.map', ['CASSINI']),
  DIONE: usgs('saturn/dione_simp_cyl.map', ['CASSINI_VOYAGER']),
  RHEA: usgs('saturn/rhea_simp_cyl.map', ['CASSINI_VOYAGER']),
  TITAN: usgs('saturn/titan_simp_cyl.map', ['CASSINI', 'Titan_HiSAR_Mosaic']),
  IAPETUS: usgs('saturn/iapetus_simp_cyl.map', ['CASSINI_VOYAGER']),
  TRITON: usgs('neptune/triton_simp_cyl.map', ['TRITON_VOYAGER2']),
  CERES: usgs('asteroid_belt/ceres_simp_cyl.map', ['Ceres_FC_global']), // Dawn Framing Camera; the map file is in asteroid_belt, not ceres
  PLUTO: usgs('pluto/pluto_simp_cyl.map', ['NEWHORIZONS_PLUTO_MOSAIC', 'NEWHORIZONS_PLUTO_ClrSHADE']), // the south (never lit in the flyby) is white in the source
  CHARON: usgs('pluto/charon_simp_cyl.map', ['NEWHORIZONS_CHARON_MOSAIC', 'NEWHORIZONS_CHARON_ClrSHADE']),
};

// ---------------------------------------------------------------------------------------------------------------- validation

/** Pixel size from the first start-of-frame marker of a JPEG, or null when none is found. */
export function jpegSize(buf: Uint8Array): { w: number; h: number } | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: (buf[i + 7] << 8) | buf[i + 8], h: (buf[i + 5] << 8) | buf[i + 6] };
    i += 2 + ((buf[i + 2] << 8) | buf[i + 3]);
  }
  return null;
}

/** Why `buf` is not the map `src` expects (an error page, a preview, a PNG), or null when it is. */
export function textureProblem(buf: Uint8Array, src: Pick<TextureSource, 'minBytes' | 'minWidth'>): string | null {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return `not a JPEG (${buf.length} bytes)`;
  const size = jpegSize(buf);
  if (buf.length < src.minBytes) return `only ${(buf.length / 1024).toFixed(0)} KiB${size ? ` (${size.w} x ${size.h})` : ''}, expected at least ${(src.minBytes / 1024).toFixed(0)} KiB`;
  if (size && size.w < src.minWidth) return `${size.w} x ${size.h}, expected at least ${src.minWidth} px wide (a preview?)`;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------- service

export interface TextureServiceOptions {
  store: KvStore;
  limiter: Limiter;
  /** the fetch to use (tests inject one) */
  fetch?: typeof fetch;
  /** serve only what is stored, never touch the network */
  offline?: boolean;
  now?: () => number;
  /** replaces the table (tests) */
  sources?: Readonly<Record<string, TextureSource>>;
}

/** A body's map bytes: from the store when held, else streamed once and stored. */
export class TextureService {
  private inflight = new Map<string, Promise<ArrayBuffer | null>>();
  private failedAt = new Map<string, number>();
  /** bodies whose stale map is being refreshed in the background */
  private refreshing = new Set<string>();
  /** maps that could not be written to the store (a full disk): kept for the session so a re-hold does not download them again */
  private session = new Map<string, Uint8Array>();
  private now: () => number;
  private table: Readonly<Record<string, TextureSource>>;

  constructor(private o: TextureServiceOptions) {
    this.now = o.now ?? Date.now;
    this.table = o.sources ?? TEXTURE_SOURCES;
  }

  /**
   * The JPEG bytes of the body's map (alone in their buffer, so they can be handed over), or null: unknown body, offline without a copy,
   * a failed or limited request. Callers that overlap share one load but each gets its own buffer: the first transfer detaches only its own.
   */
  async get(bodyId: string): Promise<ArrayBuffer | null> {
    let p = this.inflight.get(bodyId);
    if (!p) {
      p = this.load(bodyId).finally(() => this.inflight.delete(bodyId));
      this.inflight.set(bodyId, p);
    }
    const bytes = await p;
    return bytes ? bytes.slice(0) : null;
  }

  /**
   * The body's small stand-in map, only while its real map is not stored (a first run): one request through the same limiter, not
   * stored. Null when the body has no preview, the real map is already stored (ask for that instead), offline, or the request fails.
   */
  async preview(bodyId: string): Promise<ArrayBuffer | null> {
    const src = Object.hasOwn(this.table, bodyId) ? this.table[bodyId] : undefined;
    if (!src?.preview || this.o.offline) return null;
    try {
      if (await this.o.store.blobInfo(textureKey(bodyId))) return null;
    } catch { return null; }
    const got = await this.download(bodyId, { source: src.source, urls: [src.preview.url], minBytes: src.preview.minBytes, minWidth: src.preview.minWidth });
    return got ? exact(got) : null;
  }

  private async load(bodyId: string): Promise<ArrayBuffer | null> {
    const src = Object.hasOwn(this.table, bodyId) ? this.table[bodyId] : undefined;
    if (!src) return null;
    const key = textureKey(bodyId);
    let row: Awaited<ReturnType<KvStore['getBlob']>>;
    try {
      row = await this.o.store.getBlob(key);
    } catch (err) {
      console.warn(`[textures] could not read ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (row) {
      // a stale map is still the map: served at once, refreshed in the background (a failed refresh keeps it)
      if (!isFresh(row, this.now()) && !this.o.offline && !this.refreshing.has(bodyId) && !this.guarded(bodyId)) {
        this.refreshing.add(bodyId);
        void this.stream(bodyId, src).finally(() => this.refreshing.delete(bodyId));
      }
      return exact(row.data);
    }
    const kept = this.session.get(bodyId);
    if (kept) return exact(kept);
    if (this.guarded(bodyId) || this.o.offline) return null;
    const bytes = await this.stream(bodyId, src);
    return bytes ? exact(bytes) : null;
  }

  /** a body that failed lately is not asked for again for `FAILED_RETRY_MS` (on top of the limiter's blocks) */
  private guarded(bodyId: string): boolean {
    const failed = this.failedAt.get(bodyId);
    return failed !== undefined && this.now() - failed < FAILED_RETRY_MS;
  }

  /** Download the map and store it. A failure starts the guard time; a store that cannot take it keeps the bytes for the session. */
  private async stream(bodyId: string, src: TextureSource): Promise<Uint8Array | null> {
    const bytes = await this.download(bodyId, src);
    if (!bytes) {
      this.failedAt.set(bodyId, this.now());
      return null;
    }
    this.failedAt.delete(bodyId);
    const key = textureKey(bodyId);
    try {
      await this.o.store.putBlob(key, bytes, TEXTURE_TTL_MS, this.now());
      this.session.delete(bodyId);
    } catch (err) {
      // a full disk must not lose a map that was just paid for: it is served for this session and asked for again next session
      this.session.set(bodyId, bytes);
      console.warn(`[textures] could not store ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return bytes;
  }

  /** The first rung that answers a valid map; null when none does (the limiter has recorded each answer). A limit stops the ladder: nothing more is sent. */
  private async download(bodyId: string, src: TextureSource): Promise<Uint8Array | null> {
    for (const url of src.urls) {
      try {
        const r = await guardedFetch(this.o.limiter, src.source, url, {
          headers: { accept: 'image/jpeg,image/*;q=0.8' },
        }, { mode: 'demand', waitMs: QUEUE_WAIT_MS, timeoutMs: DOWNLOAD_TIMEOUT_MS, fetch: this.o.fetch });
        if ('limited' in r) {
          console.info(`[textures] ${bodyId}: not requested (${new LimitedError(src.source, r.retryAt, r.reason, r.kind, r.blockKind).message})`);
          return null;
        }
        if (!r.response.ok) {
          console.info(`[textures] ${bodyId}: HTTP ${r.response.status} from ${new URL(url).host}`);
          continue;
        }
        const bytes = new Uint8Array(await r.response.arrayBuffer());
        const problem = textureProblem(bytes, src);
        if (!problem) return bytes;
        console.info(`[textures] ${bodyId}: ${new URL(url).host} sent ${problem}`);
      } catch (err) {
        console.info(`[textures] ${bodyId}: ${err instanceof Error ? err.message : String(err)}`);
        if (err instanceof TypeError || (err instanceof DOMException && err.name === 'TimeoutError')) return null; // the host is unreachable: the next rung is on the same network
      }
    }
    return null;
  }
}

/** A copy of the bytes alone in an ArrayBuffer, so the page gets them by transfer without detaching what the store (or a memory store) holds. */
function exact(d: Uint8Array): ArrayBuffer {
  return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;
}
