import type { TileData } from '../engine/tiles';

/**
 * Tile bytes from the data engine (`Api.tile`) as an address an `<img>` can load. The bytes are same-origin, so the image never
 * taints the canvas or the texture it is drawn into, whatever the tile server's CORS headers say.
 */
export const tileObjectUrl = (d: TileData): string => URL.createObjectURL(new Blob([d.bytes as BlobPart], { type: d.type }));

/** Free an address made by `tileObjectUrl` (any other address is left alone). */
export function revokeTileUrl(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url);
}
