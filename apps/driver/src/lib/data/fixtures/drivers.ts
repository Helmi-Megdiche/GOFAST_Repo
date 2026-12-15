/**
 * Fake drivers of the mock "server" (CLAUDE.md: fake names only). The PINs are fixtures: they are compared inside the
 * mock and are never shown in the UI, never stored in the browser and never logged. Mock only.
 */
import { AMINE_ID, SAMI_ID } from "./driver-ids";

export type FixtureDriver = { id: string; firstName: string; pin: string };

/** The driver of the mockups (AL01, AL03, AL20). */
export const SAMI: FixtureDriver = { id: SAMI_ID, firstName: "Sami", pin: "2468" };
/** A second fake driver: the tests that two drivers never share a PIN count, a session or a duty state use it. */
export const AMINE: FixtureDriver = { id: AMINE_ID, firstName: "Amine", pin: "1357" };

export const FIXTURE_DRIVERS: readonly FixtureDriver[] = [SAMI, AMINE];

export function findDriver(id: string): FixtureDriver | null {
  return FIXTURE_DRIVERS.find((d) => d.id === id) ?? null;
}
