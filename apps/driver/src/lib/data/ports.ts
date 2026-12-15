/**
 * The data layer of the driver app: one interface per domain. The screens use these ports through `./index`, never an
 * adapter. Only the mock adapter exists (the driver contract is in packages/contract; the mock answers like it, no API adapter yet). Functions return codes, ids,
 * epoch ms and ISO UTC dates: never display text.
 */
import type { MissionStatus, ParcelTypeCode, ProofLevel, ServiceCode } from "@fastgo/domain";

export type DriverSession = { driverId: string; firstName: string; deviceId: string };

export type DeviceStatus =
  | { known: false }
  /** `firstName` is all the public lookup gives (contract `DriverDeviceHint`: no id). It is empty when the lookup was rate limited (429). */
  | { known: true; driver: { firstName: string }; lockedUntil: number | null };

export type SignInResult =
  | { ok: true; session: DriverSession }
  /** No count: the server never tells how many tries are left (contract, `POST /v1/driver/sessions`). It still counts and locks. */
  | { ok: false; reason: "wrong" }
  | { ok: false; reason: "locked"; lockedUntil: number }
  | { ok: false; reason: "unknownDevice" | "badFormat" | "unavailable" };

/** `ok: false`: the server did not confirm the end of the session (lost answer, 403, 5xx), so the driver is still signed in. */
export type SignOutResult = { ok: true } | { ok: false };

/** LIV-01: known device and PIN. */
export interface DriverAuthPort {
  deviceStatus(): Promise<DeviceStatus>;
  /**
   * The API adapter sends `transport` (`signInTransport()` in `lib/platform.ts`): `bearer` in the Android app, `cookie`
   * in the iPhone PWA and the browser. With `cookie` it keeps nothing but the answer in memory: the httpOnly session cookie is the
   * session. With `bearer` (step A1b, not built) it will keep the answer's `session_token` only in the Android Keystore (a secure
   * storage plugin), never in localStorage or Preferences; until then the API adapter answers `unavailable` on Android.
   */
  signIn(pin: string): Promise<SignInResult>;
  /**
   * The valid session of this device, or null. Mock: read again from the stored device and driver every time (RV-19). API: the answer
   * of the server kept in memory only (never stored), set by `restore` or `signIn` and cleared by any 401 or by `signOut`.
   */
  currentSession(): DriverSession | null;
  /**
   * Asks the server who is signed in (once at app start, before the guard runs). Mock: `currentSession()`. API: `GET /v1/driver/session`;
   * a 401 clears the memory, a network error or a 5xx changes nothing (RV-31: a session is dropped only when the server says so).
   */
  restore(): Promise<DriverSession | null>;
  /**
   * Ends the session. The device id, the enrolment and the PIN count stay. The API adapter tells the server and leaves only on 204 or
   * 401 (already over); on a lost answer, a 403 or a 5xx the cookie may still be valid, so the session stays and the result is
   * `ok: false` (RV-31). The mock always answers `ok: true`.
   */
  signOut(): Promise<SignOutResult>;
  /** Calls `listener` when the session changes here or elsewhere (a sign-in, a sign-out, a 401, another tab). Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export type DutyState = { onDuty: boolean; since: string | null };

/** LIV-02: available or unavailable. Location is not part of D0. Both calls refuse a driver who is not the signed-in one. */
export interface DutyPort {
  get(driverId: string): Promise<DutyState>;
  set(driverId: string, onDuty: boolean): Promise<DutyState>;
}

export type MissionKind = "pickup" | "delivery";

/** One end of a mission. The text comes from the order (fixtures here); the coordinates are the only thing a navigation link carries. */
export type MissionStop = {
  /** Who to ask for. Null on the `delivery` stop while the mission is `proposed`: the name comes with `accepted` (AL05 shows none). */
  name: string | null;
  street: string;
  delegation: string;
  note: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Latest time for this stop, ISO UTC, or null. */
  window: string | null;
};

/** A mission for the screens: codes, ids, numbers and ISO dates. `kind` says which stop is the mission's step. */
export type Mission = {
  id: string;
  kind: MissionKind;
  status: MissionStatus;
  trackingCode: string;
  offer: ServiceCode;
  pickup: MissionStop;
  delivery: MissionStop;
  parcels: { count: number; size: ParcelTypeCode; weightGrams: number };
  /** Cash to collect in millimes, or null. */
  cashMillimes: number | null;
  proofLevel: ProofLevel;
  offeredAt: string;
  /** End of the acceptance delay, ISO UTC. Null: no delay is set, the offer does not expire (no countdown). */
  expiresAt: string | null;
};

export type MissionRefusal =
  /** Not signed in, or not this driver's mission (the two look the same: nothing is told about another driver's mission). */
  | "notFound"
  /** The refusal reason is empty, too short or too long. */
  | "invalidReason"
  /** The mission is `expired`, or `expiresAt` is set and has passed: it can no longer be accepted or refused. */
  | "expired"
  /** The mission is in any other state than `proposed` (and is not the replay of this answer). */
  | "notOffered"
  /** The driver is off duty (accept only). */
  | "offDuty"
  /** Storage refused the write: nothing changed. */
  | "unavailable";

/**
 * Every answer carries the server's time (`serverNow`, ISO UTC). The phone's clock can be wrong: the countdown and the expiry
 * are read against `expires_at` on the server's time, so the app keeps the offset of the last answer (`lib/server-clock.ts`).
 */
export type MissionResult =
  | { ok: true; mission: Mission; serverNow: string }
  | { ok: false; reason: MissionRefusal; serverNow: string };

/** `MissionRefused` of the contract: the id and the new status only. */
export type RefuseResult =
  | { ok: true; refused: { id: string; status: "refused" }; serverNow: string }
  | { ok: false; reason: MissionRefusal; serverNow: string };

export type MissionRead = { missions: Mission[]; serverNow: string };

/**
 * LIV-03 and LIV-04. Both writes refuse a driver who is not the signed-in one. Accept and refuse replay by state, like the contract:
 * a mission already accepted (or refused) by this driver answers ok again and nothing is written, whatever the time or the duty.
 */
export interface MissionPort {
  /** The driver's live missions: `proposed` (not expired), `accepted`, `arrived`. No refused, expired or finished one. Oldest offer first. */
  list(driverId: string): Promise<MissionRead>;
  /** The `proposed` missions of `list`, oldest first. Empty while off duty. */
  offers(driverId: string): Promise<MissionRead>;
  accept(missionId: string): Promise<MissionResult>;
  refuse(missionId: string, reason: string): Promise<RefuseResult>;
  /** Mock only (the real server does it): moves every `proposed` mission whose `expiresAt` is set and at or before `now` (server time) to `expired`. Returns their ids. */
  expireDue(now: number): Promise<string[]>;
}
