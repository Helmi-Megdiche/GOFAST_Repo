/**
 * The first launch of the mock "server" (LIV-01, #189). It answers in the order of the contract `POST /v1/driver/registrations`, and
 * the same for a number with an open registration and for any other. Mock only: the real counts, locks and code live on the server.
 */
import {
  CODE_LOCK_MS,
  CODE_MAX_ATTEMPTS,
  CODE_MAX_SENDS,
  CODE_RESEND_DELAY_MS,
  CODE_SEND_WINDOW_MS,
  CODE_VALIDITY_MS,
  isPinFormat,
  normalizePhone,
} from "@fastgo/domain";
import { now } from "../../clock";
import { readItem, writeItem } from "../../storage";
import { getDeviceId, isDeviceIdStored } from "../device-id";
import { WALID } from "../fixtures/drivers";
import type { RegisterInput, RegisterResult, SendCodeResult } from "../ports";
import {
  DEVICES_KEY,
  OFFLINE_KEY,
  PHONE_SALT_KEY,
  PINS_KEY,
  PIN_STATE_KEY,
  REGISTRATIONS_KEY,
  readTable,
  writeTable,
} from "./tables";

/** Contract, PROVISIONAL: this many wrong codes in all close a registration. */
const CLOSE_AFTER_WRONG_CODES = 10;

type Registration = {
  /** The pending code: when it was sent and its tries. Null once spent, expired or locked. The code itself is never stored. */
  sentAt: number | null;
  expiresAt: number;
  tries: number;
  lockedUntil: number;
  /** Sends in the current window. */
  sends: number;
  windowStartedAt: number;
  wrongInAll: number;
  used: boolean;
};

type PinHash = { salt: string; hash: string };

const EMPTY: Registration = {
  sentAt: null,
  expiresAt: 0,
  tries: 0,
  lockedUntil: 0,
  sends: 0,
  windowStartedAt: 0,
  wrongInAll: 0,
  used: false,
};

const isRegistration = (value: unknown): value is Registration => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (v.sentAt === null || Number.isFinite(v.sentAt)) &&
    ["expiresAt", "tries", "lockedUntil", "sends", "windowStartedAt", "wrongInAll"].every((key) =>
      Number.isFinite(v[key]),
    ) &&
    typeof v.used === "boolean"
  );
};
const isPinHash = (value: unknown): value is PinHash =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as PinHash).salt === "string" &&
  typeof (value as PinHash).hash === "string";
const isString = (value: unknown): value is string => typeof value === "string";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const newSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)));
async function digest(salt: string, value: string): Promise<string> {
  const data = new TextEncoder().encode(`${salt}|${value}`);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

/** The row key of a number: a salted hash, so the number itself is not stored. Null when storage refused the salt. */
async function rowKey(phone: string): Promise<string | null> {
  let salt = readItem(PHONE_SALT_KEY);
  if (salt === null) {
    salt = newSalt();
    if (!writeItem(PHONE_SALT_KEY, salt)) return null;
  }
  return digest(salt, phone);
}

const offline = () => readItem(OFFLINE_KEY) === "1";

export async function sendMockCode(input: string): Promise<SendCodeResult> {
  if (!isDeviceIdStored(getDeviceId())) return { ok: false, reason: "storage" };
  const unavailable = { ok: false, reason: "unavailable" } as const;
  if (offline()) return unavailable;
  const phone = normalizePhone(input);
  if (phone === null) return { ok: false, reason: "badPhone" };
  const key = await rowKey(phone);
  if (key === null) return unavailable;

  const at = now();
  const rows = readTable(REGISTRATIONS_KEY, isRegistration);
  const row = { ...(rows.get(key) ?? EMPTY) };
  if (at - row.windowStartedAt >= CODE_SEND_WINDOW_MS) {
    row.sends = 0;
    row.windowStartedAt = at;
  }
  const retryAt = Math.max(
    row.lockedUntil,
    row.sentAt === null ? 0 : row.sentAt + CODE_RESEND_DELAY_MS,
    row.sends >= CODE_MAX_SENDS ? row.windowStartedAt + CODE_SEND_WINDOW_MS : 0,
  );
  if (retryAt > at) return { ok: false, reason: "rateLimited", retryAt };
  rows.set(key, {
    ...row,
    sentAt: at,
    expiresAt: at + CODE_VALIDITY_MS,
    tries: 0,
    sends: row.sends + 1,
  });
  if (!writeTable(REGISTRATIONS_KEY, rows)) return unavailable;
  return { ok: true, resendAt: at + CODE_RESEND_DELAY_MS };
}

export async function registerMockPhone({
  phone: input,
  code,
  pin,
}: RegisterInput): Promise<RegisterResult> {
  const deviceId = getDeviceId();
  if (!isDeviceIdStored(deviceId)) return { ok: false, reason: "storage" };
  const unavailable = { ok: false, reason: "unavailable" } as const;
  if (offline()) return unavailable;
  if (!isPinFormat(pin)) return { ok: false, reason: "badPin" };
  const phone = normalizePhone(input);
  if (phone === null) return { ok: false, reason: "badPhone" };
  if (readTable(DEVICES_KEY, isString).has(deviceId)) return { ok: false, reason: "deviceTaken" };
  const key = await rowKey(phone);
  if (key === null) return unavailable;
  const salt = newSalt();
  const hash = await digest(salt, pin);

  // Nothing is awaited from here on: two calls cannot both read the same count.
  const at = now();
  const rows = readTable(REGISTRATIONS_KEY, isRegistration);
  const row = { ...(rows.get(key) ?? EMPTY) };
  const keep = () => writeTable(REGISTRATIONS_KEY, rows.set(key, row));
  if (row.lockedUntil > at) return { ok: false, reason: "locked", retryAt: row.lockedUntil };
  if (row.sentAt === null) return { ok: false, reason: "noCode" };
  if (at >= row.expiresAt) {
    row.sentAt = null;
    return keep() ? { ok: false, reason: "expired" } : unavailable;
  }
  row.tries += 1;
  const open = phone === WALID.phone && !row.used && row.wrongInAll < CLOSE_AFTER_WRONG_CODES;
  if (!open || code !== WALID.smsCode) {
    row.wrongInAll += 1;
    if (row.tries >= CODE_MAX_ATTEMPTS) {
      row.lockedUntil = at + CODE_LOCK_MS;
      row.sentAt = null;
    }
    return keep()
      ? { ok: false, reason: "wrongCode", attemptsLeft: CODE_MAX_ATTEMPTS - row.tries }
      : unavailable;
  }
  // The right code is spent before the enrolment is written.
  row.sentAt = null;
  row.used = true;
  if (!keep()) return unavailable;
  const pins = readTable(PINS_KEY, isPinHash).set(WALID.id, { salt, hash });
  if (!writeTable(PINS_KEY, pins)) return unavailable;
  // This phone becomes the driver's only one, and the wrong PINs of a former one are forgotten.
  const devices = readTable(DEVICES_KEY, isString);
  for (const [id, driverId] of devices) if (driverId === WALID.id) devices.delete(id);
  if (!writeTable(DEVICES_KEY, devices.set(deviceId, WALID.id))) return unavailable;
  const states = readTable(PIN_STATE_KEY, (v): v is object => typeof v === "object" && v !== null);
  if (states.delete(WALID.id)) writeTable(PIN_STATE_KEY, states);
  return { ok: true };
}

/** The PIN of a driver: the one chosen at first launch, else the fixture's. */
export async function isDriverPin(
  driver: { id: string; pin: string | null },
  pin: string,
): Promise<boolean> {
  const chosen = readTable(PINS_KEY, isPinHash).get(driver.id);
  if (chosen === undefined) return driver.pin !== null && pin === driver.pin;
  return (await digest(chosen.salt, pin)) === chosen.hash;
}

/** AL20: the PIN that replaces the driver's one, kept as first launch keeps it (salted hash). The returned write is synchronous. */
export async function preparePin(driverId: string, pin: string): Promise<() => boolean> {
  const salt = newSalt();
  const hash = await digest(salt, pin);
  return () => writeTable(PINS_KEY, readTable(PINS_KEY, isPinHash).set(driverId, { salt, hash }));
}
