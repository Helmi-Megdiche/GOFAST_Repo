import type { PhotoBackend, StoredPhoto } from "./photo-store";

/** Tests only (happy-dom has no IndexedDB): the photo store's backend in memory. */
export function memoryPhotoBackend(rows = new Map<string, StoredPhoto>()) {
  const backend: PhotoBackend = {
    get: async (id) => rows.get(id),
    put: async (id, photo) => void rows.set(id, photo),
    delete: async (id) => void rows.delete(id),
    owners: async () => [...rows].map(([id, photo]) => [id, photo.driverId]),
  };
  return { rows, backend };
}
