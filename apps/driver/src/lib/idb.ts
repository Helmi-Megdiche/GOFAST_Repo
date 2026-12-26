/** The IndexedDB plumbing shared by the stores of the app (`photo-store.ts`, `data/api/web-vault.ts`). */

/** The longest an operation of a store may take before it counts as failed. Provisional, not in the cahier. */
export const STORE_TIMEOUT_MS = 10_000;

/** A store that does not answer is a store that failed: a screen or a run must not wait on it for ever. */
export function inTime<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), STORE_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function open(database: string, store: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("blocked"));
  });
}

/** One transaction on the one store of a database; resolves when it has committed (a full disk aborts it). */
export async function transact<T>(
  database: string,
  store: string,
  mode: IDBTransactionMode,
  work: (table: IDBObjectStore) => () => T,
): Promise<T> {
  const db = await open(database, store);
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const result = work(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(result());
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}
