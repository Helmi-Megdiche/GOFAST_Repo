import { now } from "../../clock";
import { readItem } from "../../storage";
import type { DriverAuthPort, PositionPort } from "../ports";
import { DUTY_KEY, OFFLINE_KEY, readTable, writeTable } from "./tables";

export const POSITIONS_KEY = "fg.driver.mock.positions";
const RECEIVED_MAX = 500;

type Row = {
  received: string[];
  recorded: number;
  ignored: number;
  // For the phone test (dev screen): times and durations only. Absent in an older row.
  firstAt?: string;
  lastAt?: string;
  maxGapS?: number;
  arrivedAt?: number;
  maxWaitS?: number;
};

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

export type PositionStats = {
  recorded: number;
  firstAt: string | null;
  lastAt: string | null;
  /** Longest time between two recorded points, seconds. */
  maxGapS: number;
  /** Longest time between two arrivals at the mock, seconds. */
  maxWaitS: number;
};

export function readPositionStats(driverId: string): PositionStats {
  const row = readTable(POSITIONS_KEY, isRow).get(driverId);
  return {
    recorded: row?.recorded ?? 0,
    firstAt: row?.firstAt ?? null,
    lastAt: row?.lastAt ?? null,
    maxGapS: row?.maxGapS ?? 0,
    maxWaitS: row?.maxWaitS ?? 0,
  };
}

export function resetPositionStats(driverId: string): boolean {
  const table = readTable(POSITIONS_KEY, isRow);
  table.delete(driverId);
  return writeTable(POSITIONS_KEY, table);
}

const seconds = (from: number, to: number) => Math.round(Math.abs(to - from) / 1000);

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
      const arrivedAt = now();
      if (row.arrivedAt !== undefined)
        row.maxWaitS = Math.max(row.maxWaitS ?? 0, seconds(row.arrivedAt, arrivedAt));
      row.arrivedAt = arrivedAt;
      for (const item of items) {
        if (known.has(item.eventId) || !duty) {
          ignored += 1;
          continue;
        }
        known.add(item.eventId);
        row.received.push(item.eventId);
        recorded += 1;
        if (row.lastAt !== undefined)
          row.maxGapS = Math.max(
            row.maxGapS ?? 0,
            seconds(Date.parse(row.lastAt), Date.parse(item.occurredAt)),
          );
        row.firstAt ??= item.occurredAt;
        row.lastAt = item.occurredAt;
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
