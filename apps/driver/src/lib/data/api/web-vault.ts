import type { StoredToken, TokenVault } from "@fastgo/native/session-token";
import { inTime, transact } from "../../idb";

/**
 * ZC2: the place of the offline copy in the installed web app (IndexedDB `fg.driver.offline`, one row), like `createOfflineVault` in
 * the Android app. The browser has no Keystore: the row is readable by whoever can open this origin's storage on this phone.
 */
export type VaultBackend = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
};

const DB_NAME = "fg.driver.offline";
const TABLE = "vault";
const KEY = "copy";

const indexedDbBackend: VaultBackend = {
  get: (key) =>
    transact(DB_NAME, TABLE, "readonly", (table) => {
      const request = table.get(key);
      return () => request.result as unknown;
    }),
  put: (key, value) =>
    transact(DB_NAME, TABLE, "readwrite", (table) => {
      table.put(value, key);
      return () => undefined;
    }),
  delete: (key) =>
    transact(DB_NAME, TABLE, "readwrite", (table) => {
      table.delete(key);
      return () => undefined;
    }),
};

export function createWebVault(backend: VaultBackend = indexedDbBackend): TokenVault {
  return {
    async read() {
      const row = (await inTime(backend.get(KEY))) as StoredToken | undefined;
      return typeof row?.token === "string" ? row : null;
    },
    write: (value) => inTime(backend.put(KEY, value)),
    clear: () => inTime(backend.delete(KEY)),
  };
}
