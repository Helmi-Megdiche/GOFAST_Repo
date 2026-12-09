/**
 * The data layer of the driver app: one interface per domain. The screens use these ports through `./index`, never an
 * adapter. Only the mock adapter exists in D0 (no driver route in packages/contract yet). Functions return codes, ids,
 * epoch ms and ISO UTC dates: never display text.
 */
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
