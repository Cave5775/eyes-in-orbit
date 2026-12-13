/**
 * Ask the browser to keep this origin's storage (`navigator.storage.persist()`). Only a window can ask: the data worker has no
 * `persist` and only reads `persisted()`. Never throws, and the caller does not wait for it. Skipped when already granted.
 */
export async function requestPersistentStorage(storage: Partial<Pick<StorageManager, 'persist' | 'persisted'>> | undefined = typeof navigator === 'undefined' ? undefined : navigator.storage): Promise<boolean> {
  try {
    if (!storage || typeof storage.persist !== 'function') return false;
    if (typeof storage.persisted === 'function' && (await storage.persisted())) return true;
    return (await storage.persist()) === true;
  } catch {
    return false;
  }
}
