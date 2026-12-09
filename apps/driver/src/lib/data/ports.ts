/**
 * The data layer of the driver app: one interface per domain. The screens use these ports through `./index`, never an
 * adapter. Only the mock adapter exists in D0 (no driver route in packages/contract yet). Functions return codes, ids,
 * epoch ms and ISO UTC dates: never display text.
 */
import type { MissionStatus, ParcelTypeCode, ProofLevel, ServiceCode } from "@fastgo/domain";

export type DriverSession = { driverId: string; firstName: string; deviceId: string };

export type DeviceStatus =
  | { known: false }
  | { known: true; driver: { id: string; firstName: string }; lockedUntil: number | null };

export type SignInResult =
  | { ok: true; session: DriverSession }
  | { ok: false; reason: "wrong"; attemptsLeft: number }
  | { ok: false; reason: "locked"; lockedUntil: number }
  | { ok: false; reason: "unknownDevice" | "badFormat" | "unavailable" };

/** LIV-01: known device and PIN. */
export interface DriverAuthPort {
  deviceStatus(): Promise<DeviceStatus>;
  signIn(pin: string): Promise<SignInResult>;
  /** The valid session of this device, or null. Read again from the stored device and driver every time (RV-19). */
  currentSession(): DriverSession | null;
  /** Ends the session. The device id, the enrolment and the PIN count stay. */
  signOut(): void;
}

export type DutyState = { onDuty: boolean; since: string | null };

/** LIV-02: available or unavailable. Location is not part of D0. Both calls refuse a driver who is not the signed-in one. */
export interface DutyPort {
  get(driverId: string): Promise<DutyState>;
  set(driverId: string, onDuty: boolean): Promise<DutyState>;
}

/**
 * Every driver write carries an event made on the phone at the click (R402): the server ignores an `eventId` it already has.
 * Create it once per action and reuse it on a retry (`lib/event.ts`).
 */
export type DriverEvent = { eventId: string; occurredAt: string };

export type MissionKind = "pickup" | "delivery";

/** One end of a mission. The text comes from the order (fixtures here); the coordinates are the only thing a navigation link carries. */
export type MissionStop = {
  name: string;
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
  expiresAt: string;
};

export type MissionRefusal =
  /** Not signed in, or not this driver's mission (the two look the same: nothing is told about another driver's mission). */
  | "notFound"
  /** The event body is malformed (not a UUID, not an ISO date). */
  | "invalidEvent"
  /** The refusal reason is empty, too short or too long. */
  | "invalidReason"
  /** This `eventId` was already used for another body. */
  | "eventReused"
  /** `expires_at` has passed: the mission can no longer be accepted or refused. */
  | "expired"
  /** The driver is off duty (accept only). */
  | "offDuty"
  /** The mission state does not allow the move (`checkMissionMove`): already accepted, refused, expired... */
  | "illegalMove"
  /** Storage refused the write: nothing changed. */
  | "unavailable";

/**
 * Every answer carries the server's time (`serverNow`, ISO UTC). The phone's clock can be wrong: the countdown and the expiry
 * are read against `expires_at` on the server's time, so the app keeps the offset of the last answer (`lib/server-clock.ts`).
 */
export type MissionResult =
  | { ok: true; mission: Mission; serverNow: string }
  | { ok: false; reason: MissionRefusal; serverNow: string };

export type MissionRead = { missions: Mission[]; serverNow: string };

/** LIV-03 and LIV-04. Both writes refuse a driver who is not the signed-in one. */
export interface MissionPort {
  /** Every mission of the driver, whatever its state, oldest offer first. The screens group them. */
  list(driverId: string): Promise<MissionRead>;
  /** Missions in the `proposed` state for this driver whose `expiresAt` has not passed, oldest first. Empty while off duty. */
  offers(driverId: string): Promise<MissionRead>;
  accept(missionId: string, event: DriverEvent): Promise<MissionResult>;
  refuse(missionId: string, reason: string, event: DriverEvent): Promise<MissionResult>;
  /** Mock only (the real server does it): moves every `proposed` mission whose `expiresAt` is at or before `now` (server time) to `expired`. Returns their ids. */
  expireDue(now: number): Promise<string[]>;
}
