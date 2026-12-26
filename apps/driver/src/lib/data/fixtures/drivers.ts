/**
 * Fake drivers of the mock "server" (CLAUDE.md: fake names only). The PINs are fixtures: they are compared inside the
 * mock and are never shown in the UI, never stored in the browser and never logged. Mock only.
 */
import { AMINE_ID, SAMI_ID, WALID_ID } from "./driver-ids";

export type FixtureDriver = {
  id: string;
  firstName: string;
  pin: string | null;
  /** AL20: the number of the driver's logistics manager (fake), null when none is set. */
  managerPhone: string | null;
};

/** The driver of the mockups (AL01, AL03, AL20). */
export const SAMI: FixtureDriver & { pin: string } = {
  id: SAMI_ID,
  firstName: "Sami",
  pin: "2468",
  managerPhone: "+21620000000",
};
/** A second fake driver: the tests that two drivers never share a PIN count, a session or a duty state use it. */
export const AMINE: FixtureDriver & { pin: string } = {
  id: AMINE_ID,
  firstName: "Amine",
  pin: "1357",
  managerPhone: null,
};

/**
 * A driver whose phone is not registered yet (LIV-01 first launch): the manager has opened the registration of this fake number, once.
 * No PIN: the driver chooses it. `smsCode` is the code the mock "SMS" carries.
 */
export const WALID: FixtureDriver & { phone: string; smsCode: string } = {
  id: WALID_ID,
  firstName: "Walid",
  pin: null,
  managerPhone: "+21620000000",
  phone: "+21629000111",
  smsCode: "730518",
};

/** The drivers with a preset PIN. */
export const FIXTURE_DRIVERS: readonly (FixtureDriver & { pin: string })[] = [SAMI, AMINE];

export function findDriver(id: string): FixtureDriver | null {
  return [...FIXTURE_DRIVERS, WALID].find((d) => d.id === id) ?? null;
}
