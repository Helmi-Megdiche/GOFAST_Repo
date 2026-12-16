import { readItem } from "../../storage";
import type { DriverAuthPort, PositionPort } from "../ports";
import { DUTY_KEY, OFFLINE_KEY, readTable, writeTable } from "./tables";

export const POSITIONS_KEY = "fg.driver.mock.positions";
const RECEIVED_MAX = 500;

type Row = { received: string[]; recorded: number; ignored: number };

const isRow = (value: unknown): value is Row => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Array.isArray(v.received) &&
    v.received.every((e) => typeof e === "string") &&
    typeof v.recorded === "number" &&
    typeof v.ignored === "number"
  );
};

const onDuty = (driverId: string): boolean => {
  const raw = readTable(DUTY_KEY, (v): v is { onDuty: boolean } => {
    return (
      typeof v === "object" && v !== null && typeof (v as { onDuty?: unknown }).onDuty === "boolean"
    );
  }).get(driverId);
  return raw?.onDuty === true;
};

/**
 * The mock "server" of positions: counts only, no coordinates (personal data). Points taken while the mock duty is off are ignored,
 * a known event id counts in `ignored`. `fg.driver.mock.offline` = "1" makes it unreachable.
 */
export function createMockPositionPort(auth: Pick<DriverAuthPort, "currentSession">): PositionPort {
  return {
    async send(driverId, items) {
      if (auth.currentSession()?.driverId !== driverId) return { kind: "ended" };
      if (readItem(OFFLINE_KEY) === "1") return { kind: "unavailable" };
      const table = readTable(POSITIONS_KEY, isRow);
      const row = table.get(driverId) ?? { received: [], recorded: 0, ignored: 0 };
      const known = new Set(row.received);
      const duty = onDuty(driverId);
      let recorded = 0;
      let ignored = 0;
      for (const item of items) {
        if (known.has(item.eventId) || !duty) {
          ignored += 1;
          continue;
        }
        known.add(item.eventId);
        row.received.push(item.eventId);
        recorded += 1;
      }
      row.received = row.received.slice(-RECEIVED_MAX);
      row.recorded += recorded;
      row.ignored += ignored;
      table.set(driverId, row);
      if (!writeTable(POSITIONS_KEY, table)) return { kind: "unavailable" };
      return { kind: "ok", recorded, ignored };
    },
  };
}
