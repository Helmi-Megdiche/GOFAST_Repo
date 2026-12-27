import { cashGap } from "@fastgo/domain";
import { now } from "../../clock";
import type { DriverAuthPort } from "../ports";
import { devCashStore, recordMissionCash } from "./cash";

/**
 * Dev only (like `dev-offers.ts`): plays the other people of the cash for the e2e: the cashier's count of a `declared` session, and a cash
 * line for the ceiling tests. Built from the gated dev screen only, never from the production mock port; `check:dist` fails if the bundle
 * holds the marker.
 */
export const DEV_CASH_TOOL_MARKER = "fg-driver-dev-cash-tool";

/** The setting `cash_answer_hours` at its first value (48 h, GH-466). */
const CASH_ANSWER_MS = 48 * 3_600_000;

export type DevCashTool = {
  readonly marker: typeof DEV_CASH_TOOL_MARKER;
  /** The cashier (Hana, a fake name) counts the driver's `declared` session. A gap needs a reason (R705). True when it was counted. */
  count(countedMillimes: number, reason?: string): boolean;
  /** GOFAST settles the driver's `counted` gap without them (GH-466). True when it was settled. */
  settleWithout(): boolean;
  /** One cash line of this driver on the open session, as a finished mission would add it (`kind` of the mission decides the segment). */
  addLine(millimes: number, kind?: "delivery" | "pickup"): boolean;
};

export function createDevCashTool(auth: Pick<DriverAuthPort, "currentSession">): DevCashTool {
  const driverId = () => auth.currentSession()?.driverId ?? null;
  return {
    marker: DEV_CASH_TOOL_MARKER,
    count(countedMillimes, reason) {
      const id = driverId();
      if (id === null) return false;
      const sessions = devCashStore.loadSessions();
      const row = [...sessions.values()].find((s) => s.driverId === id && s.status === "declared");
      if (row === undefined) return false;
      const expected = row.entries.reduce((sum, e) => sum + e.collectedMillimes, 0);
      const gap = cashGap(expected, countedMillimes);
      if (gap !== 0 && (reason ?? "").trim() === "") return false;
      const at = now();
      return devCashStore.writeSessions(
        new Map(sessions).set(row.id, {
          ...row,
          status: "counted",
          countedMillimes,
          countedAt: new Date(at).toISOString(),
          driverAnswerDueAt: gap === 0 ? null : new Date(at + CASH_ANSWER_MS).toISOString(),
          countedBy: { id: "cashier-fake", name: "Hana" },
          countReason: gap === 0 ? null : (reason ?? "").trim(),
          gapMillimes: gap,
        }),
      );
    },
    settleWithout() {
      const id = driverId();
      const sessions = devCashStore.loadSessions();
      const row = [...sessions.values()].find((s) => s.driverId === id && s.status === "counted");
      // A count with no gap is closed the same way, unconfirmed (WA8).
      if (row === undefined) return false;
      return devCashStore.writeSessions(
        new Map(sessions).set(row.id, {
          ...row,
          status: "closed",
          settledWithoutDriver: true,
          driverAnswerDueAt: null,
        }),
      );
    },
    addLine(millimes, kind = "delivery") {
      const id = driverId();
      if (id === null) return false;
      return recordMissionCash({
        driverId: id,
        missionId: `dev-${crypto.randomUUID()}`,
        trackingCode: `FG-D${Math.floor(Math.random() * 900 + 100)}-DEVX`,
        kind,
        cashMillimes: millimes,
        parcelId: kind === "delivery" ? crypto.randomUUID() : null,
      });
    },
  };
}
