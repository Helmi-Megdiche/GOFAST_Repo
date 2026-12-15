import { now } from "../../clock";
import type { DriverAuthPort, DutyPort, DutyState } from "../ports";
import { DutyRefused } from "../ports";
import { DUTY_KEY, readTable, writeTable } from "./tables";

const OFF: DutyState = { onDuty: false, since: null };

const isDutyState = (value: unknown): value is DutyState => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.onDuty === "boolean" && (v.since === null || typeof v.since === "string");
};

/**
 * `hasActiveMission` says whether the driver has an `accepted` or `arrived` mission. It is a function, given by the caller and called
 * only when going off duty, so this file does not import the missions adapter (which imports the duty port: a circular import).
 * Like the API, going off duty then throws `DutyRefused("activeMission")` (LIV-02).
 */
export function createMockDutyPort(
  auth: Pick<DriverAuthPort, "currentSession">,
  hasActiveMission: (driverId: string) => Promise<boolean> = async () => false,
): DutyPort {
  // The duty belongs to the driver (RV-17), and only the signed-in driver reads or changes it (RV-19).
  function requireDriver(driverId: string): void {
    if (auth.currentSession()?.driverId !== driverId)
      throw new Error("not signed in as this driver");
  }

  return {
    async get(driverId) {
      requireDriver(driverId);
      return readTable(DUTY_KEY, isDutyState).get(driverId) ?? OFF;
    },

    async set(driverId, onDuty) {
      requireDriver(driverId);
      if (!onDuty && (await hasActiveMission(driverId))) throw new DutyRefused("activeMission");
      const table = readTable(DUTY_KEY, isDutyState);
      const previous = table.get(driverId) ?? OFF;
      const next: DutyState = onDuty
        ? {
            onDuty: true,
            since:
              previous.onDuty && previous.since !== null
                ? previous.since
                : new Date(now()).toISOString(),
          }
        : OFF;
      table.set(driverId, next);
      if (!writeTable(DUTY_KEY, table)) throw new Error("storage refused the write");
      return next;
    },
  };
}
