import { readItem, writeItem } from "../../storage";

/**
 * The mock tables of the driver app, kept in localStorage on this device (`fg.driver.mock.*`). A table is a JSON object
 * of rows by key. Anything that is not an object, and any row that does not have the right shape, reads as missing:
 * a damaged storage never throws. A Map is used so a key such as "__proto__" or "constructor" is just a key.
 *
 * Limit of a client-only mock (GH-49 S3): a missing row is "no row", so removing the `pinState` row lifts the PIN lock, and a
 * missing `devices` row only makes the device unknown. The real PIN count and lock must live on the server; the lock the
 * client shows is display only.
 */
export const DEVICES_KEY = "fg.driver.mock.devices";
export const PIN_STATE_KEY = "fg.driver.mock.pinState";
export const DUTY_KEY = "fg.driver.mock.duty";
export const MISSIONS_KEY = "fg.driver.mock.missions";
/** The mock cash sessions of every driver (FIN-06): rows by session id, with the driver, the entries and the keys of the steps. */
export const CASH_KEY = "fg.driver.mock.cash";
export const PHOTOS_KEY = "fg.driver.mock.photos";
/** LIV-01 first launch: the registration state of each number that asked for a code, keyed by a salted hash of the number. No code. */
export const REGISTRATIONS_KEY = "fg.driver.mock.registrations";
/** The random salt of those keys. */
export const PHONE_SALT_KEY = "fg.driver.mock.phoneSalt";
/** The PIN each driver chose at first launch, as a salted hash (never the PIN). */
export const PINS_KEY = "fg.driver.mock.pins";
/**
 * Dev switch (e2e): "1" makes the mock "server" unreachable for proofs, failed deliveries, photo uploads and the first launch (they
 * answer `unavailable`).
 */
export const OFFLINE_KEY = "fg.driver.mock.offline";
/** Dev switch (e2e): while "1", the mock agent does not validate. */
export const AGENT_HOLD_KEY = "fg.driver.mock.agentHold";

/** XC4: the chats of the delivery missions, `{missionId: {messages, readUpTo, keys}}`. */
export const CHAT_KEY = "fg.driver.mock.chat";

/** LIV-11: the days each driver said they cannot work, `{driverId: ["YYYY-MM-DD"]}`. */
export const UNAVAILABLE_KEY = "fg.driver.mock.unavailable";

export function readTable<T>(key: string, isRow: (value: unknown) => value is T): Map<string, T> {
  const rows = new Map<string, T>();
  const raw = readItem(key);
  if (raw === null) return rows;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return rows;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return rows;
  for (const [rowKey, value] of Object.entries(parsed)) {
    if (isRow(value)) rows.set(rowKey, value);
  }
  return rows;
}

/** True when the table was stored. */
export function writeTable<T>(key: string, rows: Map<string, T>): boolean {
  return writeItem(key, JSON.stringify(Object.fromEntries(rows)));
}
