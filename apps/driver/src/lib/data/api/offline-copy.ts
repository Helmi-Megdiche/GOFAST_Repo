import type { StoredToken, TokenVault } from "@fastgo/native/session-token";
import type { DriverSession, DutyState, Mission } from "../ports";

/** PROVISIONAL: the server's fixed session length (#189). The copy opens nothing after it, in the Android app and in the web app. */
export const OFFLINE_OPEN_MS = 12 * 3600_000;
/** How far in the future a sign-in may look before the phone's clock is not believed. */
const CLOCK_SLACK_MS = 5 * 60_000;

/** AL20: a number of the contract's form, else null. */
export const readManagerPhone = (value: unknown): string | null =>
  typeof value === "string" && /^\+216\d{8}$/.test(value) ? value : null;

export type OfflineMissions = { duty: DutyState; missions: Mission[] };

type Copy = {
  v: 1;
  /** SHA-256 of the session token the copy belongs to: another session never reads it. In the web app, of one constant. */
  tokenHash: string;
  driverId: string;
  firstName: string;
  /** AL20. Absent in a copy written before it: read as null. */
  managerPhone?: string | null;
  signedInAt: number;
  duty: DutyState | null;
  missions: Mission[] | null;
};

async function hash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isDuty = (value: unknown) =>
  isObject(value) &&
  typeof value.onDuty === "boolean" &&
  (value.since === null || typeof value.since === "string");

const isMission = (value: unknown) =>
  isObject(value) &&
  typeof value.id === "string" &&
  (value.status === "accepted" || value.status === "arrived") &&
  isObject(value.pickup) &&
  isObject(value.delivery) &&
  isObject(value.parcels) &&
  Array.isArray(value.items);

const isCopy = (value: unknown): value is Copy =>
  isObject(value) &&
  value.v === 1 &&
  typeof value.tokenHash === "string" &&
  typeof value.driverId === "string" &&
  typeof value.firstName === "string" &&
  Number.isFinite(value.signedInAt) &&
  (value.duty === null || isDuty(value.duty)) &&
  (value.missions === null || (Array.isArray(value.missions) && value.missions.every(isMission)));

/**
 * LIV-10, #612: what opens the app when it was closed and there is no network: who signed in and the missions under way, in a vault
 * of its own: the Android Keystore in the Android app, IndexedDB in the web app installed on the home screen (ZC2), where the session
 * cookie is httpOnly, so the copy is bound to a constant and not to a token. Never in localStorage. Vault operations run in call order
 * and none rejects: a vault failure means no copy.
 */
export function createOfflineCopy(options: {
  vault: TokenVault;
  deviceId: () => string;
  /** The phone's clock (epoch ms), at sign-in and at the reopen: the server's time is not known without network. */
  now: () => number;
  /** ZC2, the web only: the key of the sign-in now (`cookie-mark.ts`). Another window may have ended the one this copy was read for. */
  sessionKey?: () => string | null;
}) {
  const { vault, deviceId, now, sessionKey } = options;
  let kept: Copy | null = null;
  let loaded = false;
  let queue: Promise<unknown> = Promise.resolve();

  function run<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
    const result = queue.then(operation).catch(() => fallback);
    queue = result;
    return result;
  }

  async function wipe() {
    kept = null;
    loaded = true;
    await vault.clear().catch(() => {});
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const stored: StoredToken | null = await vault.read();
      if (stored === null) return;
      // The vault keeps {token, deviceId}: the copy travels as JSON in `token`.
      const value: unknown = JSON.parse(stored.token);
      if (!isCopy(value)) await wipe();
      else if (stored.deviceId === deviceId()) kept = value;
    } catch {
      await wipe();
    }
  }

  async function write(copy: Copy) {
    try {
      await vault.write({ token: JSON.stringify(copy), deviceId: deviceId() });
      kept = copy;
    } catch {
      // An older copy must not come back.
      await wipe();
    }
  }

  /** The copy, if it may open the app. One past its time holds names and addresses for nothing: it goes. */
  async function open() {
    await load();
    if (kept === null) return null;
    const age = now() - kept.signedInAt;
    if (age >= OFFLINE_OPEN_MS) await wipe();
    return age >= -CLOCK_SLACK_MS ? kept : null;
  }

  /** The copy, if it is this driver's and still this window's: the only one that may be written again. */
  async function own(driverId: string): Promise<Copy | null> {
    await load();
    if (kept === null || kept.driverId !== driverId) return null;
    if (sessionKey) {
      const key = sessionKey();
      const same = key !== null && (await hash(key)) === kept.tokenHash;
      if (!same || sessionKey() !== key) {
        // Not this window's copy any more: the next read takes what is stored.
        kept = null;
        loaded = false;
        return null;
      }
    }
    return kept;
  }

  /** Writes only what differs. */
  async function change(next: Copy) {
    if (JSON.stringify(next) !== JSON.stringify(kept)) await write(next);
  }

  return {
    /** At a successful sign-in only. */
    start(session: DriverSession, token: string): Promise<void> {
      const signedInAt = now();
      return run(async () => {
        loaded = true;
        await write({
          v: 1,
          tokenHash: await hash(token),
          driverId: session.driverId,
          firstName: session.firstName,
          managerPhone: session.managerPhone,
          signedInAt,
          duty: null,
          missions: null,
        });
      }, undefined);
    },
    session(token: string): Promise<DriverSession | null> {
      return run(async () => {
        const copy = await open();
        if (copy === null || copy.tokenHash !== (await hash(token))) return null;
        return {
          driverId: copy.driverId,
          firstName: copy.firstName,
          deviceId: deviceId(),
          managerPhone: readManagerPhone(copy.managerPhone),
        };
      }, null);
    },
    saveMissions(driverId: string, { duty, missions }: OfflineMissions): Promise<void> {
      return run(async () => {
        const mine = await own(driverId);
        if (mine === null) return;
        const under = duty.onDuty
          ? missions.filter((m) => m.status === "accepted" || m.status === "arrived")
          : [];
        await change({ ...mine, duty, missions: under });
      }, undefined);
    },
    /** AL20: a later session read brought another number. */
    saveManagerPhone(driverId: string, managerPhone: string | null): Promise<void> {
      return run(async () => {
        const mine = await own(driverId);
        if (mine !== null) await change({ ...mine, managerPhone });
      }, undefined);
    },
    missions(driverId: string): Promise<OfflineMissions | null> {
      return run(async () => {
        const copy = await open();
        if (copy === null || copy.driverId !== driverId) return null;
        if (copy.duty === null || copy.missions === null) return null;
        return { duty: copy.duty, missions: copy.missions };
      }, null);
    },
    clear: (): Promise<void> => run(wipe, undefined),
    /** Wipes a copy that is another driver's. */
    keepOnly: (driverId: string): Promise<void> =>
      run(async () => {
        // What is stored, not what this window remembers: another one may have signed that driver in.
        kept = null;
        loaded = false;
        await load();
        if (kept !== null && (kept as Copy).driverId !== driverId) await wipe();
      }, undefined),
  };
}

export type OfflineCopy = ReturnType<typeof createOfflineCopy>;
