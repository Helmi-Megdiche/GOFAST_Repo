/**
 * LIV-10: the photos and signature images that wait to be sent, in IndexedDB (`fg.driver.photos`), one row per file id:
 * `{driverId, type, bytes}`. The bytes are an ArrayBuffer, not a Blob (WebKit). Nothing here throws and nothing is logged.
 */
export type StoredPhoto = { driverId: string; type: string; bytes: ArrayBuffer };

export type PhotoBackend = {
  get(id: string): Promise<StoredPhoto | undefined>;
  put(id: string, photo: StoredPhoto): Promise<void>;
  delete(id: string): Promise<void>;
  /** `[file id, driver id]` of every row. */
  owners(): Promise<[string, string][]>;
};

/** The longest an operation of the store may take before it counts as failed. Provisional, not in the cahier. */
export const STORE_TIMEOUT_MS = 10_000;

/** A store that does not answer is a store that failed: a screen or a run must not wait on it for ever. */
function inTime<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), STORE_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const DB_NAME = "fg.driver.photos";
const TABLE = "photos";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(TABLE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("blocked"));
  });
}

/** One transaction; resolves when it has committed (a full disk aborts it). */
async function run<T>(mode: IDBTransactionMode, work: (table: IDBObjectStore) => () => T) {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(TABLE, mode);
      const result = work(transaction.objectStore(TABLE));
      transaction.oncomplete = () => resolve(result());
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export function indexedDbBackend(): PhotoBackend {
  return {
    get: (id) =>
      run("readonly", (table) => {
        const request = table.get(id);
        return () => request.result as StoredPhoto | undefined;
      }),
    put: (id, photo) =>
      run("readwrite", (table) => {
        table.put(photo, id);
        return () => undefined;
      }),
    delete: (id) =>
      run("readwrite", (table) => {
        table.delete(id);
        return () => undefined;
      }),
    owners: () =>
      run("readonly", (table) => {
        const found: [string, string][] = [];
        const request = table.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor === null) return;
          found.push([String(cursor.key), (cursor.value as StoredPhoto).driverId]);
          cursor.continue();
        };
        return () => found;
      }),
  };
}

export function createPhotoStore(backend: PhotoBackend) {
  let askedToPersist = false;
  return {
    /** False when the photo is not kept (no room, blocked storage). */
    async put(driverId: string, id: string, blob: Blob): Promise<boolean> {
      if (!askedToPersist) {
        askedToPersist = true;
        // Best effort, not awaited: the browser may otherwise clear the store when the phone runs short of room.
        try {
          void navigator.storage?.persist?.().catch(() => {});
        } catch {
          // Not offered: nothing to ask.
        }
      }
      try {
        const bytes = await inTime(blob.arrayBuffer());
        await inTime(backend.put(id, { driverId, type: blob.type, bytes }));
        return true;
      } catch {
        return false;
      }
    },
    /** Null: the file is not there. `unreadable`: the store did not answer, try again later (the file may well be there). */
    async get(id: string): Promise<Blob | null | "unreadable"> {
      try {
        const photo = await inTime(backend.get(id));
        return photo === undefined ? null : new Blob([photo.bytes], { type: photo.type });
      } catch {
        return "unreadable";
      }
    },
    async remove(id: string): Promise<void> {
      try {
        await inTime(backend.delete(id));
      } catch {
        // Left behind: the sweep at the next start takes it.
      }
    },
    /** Removes the files of this driver that `isUsed` does not know. Another driver's files are never touched. */
    async sweep(driverId: string, isUsed: (id: string) => boolean): Promise<void> {
      try {
        for (const [id, owner] of await inTime(backend.owners()))
          if (owner === driverId && !isUsed(id)) await inTime(backend.delete(id));
      } catch {
        // Next start.
      }
    },
  };
}

export const photoStore = createPhotoStore(indexedDbBackend());
