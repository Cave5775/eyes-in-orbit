import * as THREE from 'three';

/**
 * A body's map as a GPU texture: the JPEG bytes the data engine streams and stores (Api `bodyTexture`) are decoded off the main thread by
 * `createImageBitmap` (flipped on decode, because WebGL does not flip an ImageBitmap on upload: `flipY` is false), mipmapped by three as
 * any texture. The caller sets the colour space and anisotropy and scales it to the GPU's limit (`celestial.ts` `fitTexture`).
 */
export async function decodeBodyTexture(bytes: ArrayBuffer): Promise<THREE.Texture> {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }), { imageOrientation: 'flipY' });
  const tex = new THREE.Texture(bitmap);
  tex.flipY = false;
  tex.needsUpdate = true;
  // the GPU has its own copy after the upload: the bitmap's memory (8192 x 4096 x 4 = 134 MB for the Earth) is freed at once. The price: a lost
  // WebGL context cannot re-upload this texture (the map would stay black); the stored bytes could be decoded again, which is not built
  tex.onUpdate = () => closeImage(tex);
  return tex;
}

/** Free the decoded pixels of a texture made by `decodeBodyTexture` (other images are left alone). */
export function closeImage(tex: THREE.Texture): void {
  const img = tex.image as unknown;
  if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) img.close();
}

/** A texture that is not used after all (a late arrival, a replaced preview): its pixels and its GPU copy go. */
export function releaseTexture(tex: THREE.Texture): void {
  closeImage(tex);
  tex.dispose();
}

/** What `MapEnv.loadTexture` is in the app: ask the engine for the body's bytes, decode them, call `onLoad`; `onError` when there is no map or it is not an image. */
export function bodyTextureLoader(getBytes: (bodyId: string) => Promise<ArrayBuffer | null>): (bodyId: string, onLoad: (tex: THREE.Texture) => void, onError: () => void) => void {
  return (bodyId, onLoad, onError) => {
    getBytes(bodyId)
      .then((bytes) => (bytes ? decodeBodyTexture(bytes) : Promise.reject(new Error('no map'))))
      .then(onLoad, () => onError());
  };
}
