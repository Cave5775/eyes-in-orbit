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
  return tex;
}

/** What `MapEnv.loadTexture` is in the app: ask the engine for the body's bytes, decode them, call `onLoad`; `onError` when there is no map or it is not an image. */
export function bodyTextureLoader(getBytes: (bodyId: string) => Promise<ArrayBuffer | null>): (bodyId: string, onLoad: (tex: THREE.Texture) => void, onError: () => void) => void {
  return (bodyId, onLoad, onError) => {
    getBytes(bodyId)
      .then((bytes) => (bytes ? decodeBodyTexture(bytes) : Promise.reject(new Error('no map'))))
      .then(onLoad, () => onError());
  };
}
