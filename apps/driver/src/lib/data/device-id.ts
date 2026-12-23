import { readItem, writeItem } from "../storage";

export const DEVICE_ID_KEY = "fg.driver.deviceId";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isDeviceId = (value: string): boolean => UUID.test(value);

/** The id of this device, created on first launch and kept. A stored value that is not a UUID is replaced. */
export function getDeviceId(): string {
  const stored = readItem(DEVICE_ID_KEY);
  if (stored !== null && isDeviceId(stored)) return stored;
  const id = crypto.randomUUID();
  writeItem(DEVICE_ID_KEY, id);
  return id;
}

/**
 * Dev screen only: the id printed by `driver:enrol` (staging), pasted so this phone is the enrolled device. False when it is not a
 * UUID (nothing is written) or storage refused.
 */
export function setDeviceId(value: string): boolean {
  const id = value.trim().toLowerCase();
  return isDeviceId(id) && writeItem(DEVICE_ID_KEY, id);
}

/**
 * True when `id` is really kept (re-read from storage). The first launch checks it before anything is sent: with storage that refuses
 * writes, `getDeviceId()` gives a new id on every call and a registration would be spent on an id that is lost (LIV-01).
 */
export function isDeviceIdStored(id: string): boolean {
  return readItem(DEVICE_ID_KEY) === id;
}
