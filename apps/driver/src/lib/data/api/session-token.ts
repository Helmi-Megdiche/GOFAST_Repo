import { Capacitor } from "@capacitor/core";
import { SecureStorage } from "@capgo/capacitor-secure-storage";

/**
 * The bearer session token of the Android app (LIV-01): kept in memory, and in the Android Keystore through a `TokenVault`, never
 * anywhere else. Nothing here logs. An iPhone Keychain version only needs another vault.
 */
export type StoredToken = { token: string; deviceId: string };

export interface TokenVault {
  read(): Promise<StoredToken | null>;
  write(value: StoredToken): Promise<void>;
  clear(): Promise<void>;
}

const AT = { key: "session", prefix: "gofast.driver." };

/** The plugin's web version writes to localStorage, so the vault refuses everywhere but in the native app. */
function nativeOnly(): void {
  if (!Capacitor.isNativePlatform()) throw new Error("secure storage needs the native app");
}

export function createKeystoreVault(): TokenVault {
  return {
    async read() {
      nativeOnly();
      const { value } = await SecureStorage.get(AT);
      return value === null ? null : (JSON.parse(value) as StoredToken);
    },
    async write(value) {
      nativeOnly();
      await SecureStorage.set({ ...AT, value: JSON.stringify(value) });
    },
    async clear() {
      nativeOnly();
      await SecureStorage.remove(AT);
    },
  };
}

const isStored = (value: unknown): value is StoredToken =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as StoredToken).token === "string" &&
  (value as StoredToken).token !== "" &&
  typeof (value as StoredToken).deviceId === "string";

export function createSessionToken(options: { vault: TokenVault; deviceId: () => string }) {
  const { vault, deviceId } = options;
  let token: string | null = null;
  /** `set` or `clear` was called: what the vault held before no longer counts. */
  let changed = false;
  let loading: Promise<void> | null = null;
  let clearOwed = false;
  let queue: Promise<void> = Promise.resolve();

  // Vault operations run one after the other, in call order. None of them rejects.
  const next = (operation: () => Promise<void>) => (queue = queue.then(operation));

  const wipe = async () => {
    try {
      await vault.clear();
      clearOwed = false;
    } catch {
      clearOwed = true;
    }
  };

  async function read() {
    let stored: unknown;
    try {
      stored = await vault.read();
    } catch {
      // Unreadable, for example a value the Keystore can no longer decrypt.
      if (!changed) await wipe();
      return;
    }
    if (changed || stored === null) return;
    if (isStored(stored) && stored.deviceId === deviceId()) token = stored.token;
    else await wipe();
  }

  return {
    /** Reads the vault, once. */
    load(): Promise<void> {
      if (clearOwed) void next(wipe);
      loading ??= next(read);
      return loading;
    },
    current: (): string | null => token,
    set(value: string): Promise<void> {
      changed = true;
      token = value;
      const stored = { token: value, deviceId: deviceId() };
      return next(async () => {
        try {
          await vault.write(stored);
          clearOwed = false;
        } catch {
          // The session stays in memory only; the older value must not come back at the next start.
          await wipe();
        }
      });
    },
    clear(): Promise<void> {
      changed = true;
      token = null;
      return next(wipe);
    },
  };
}

export type SessionToken = ReturnType<typeof createSessionToken>;
