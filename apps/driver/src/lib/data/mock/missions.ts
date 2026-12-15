import {
  MISSION_NEXT,
  checkMissionMove,
  cleanRefusalReason,
  type MissionStatus,
} from "@fastgo/domain";
import { now } from "../../clock";
import { FIXTURE_MISSIONS, type FixtureMission } from "../fixtures/missions";
import type {
  DriverAuthPort,
  DutyPort,
  Mission,
  MissionPort,
  MissionRefusal,
  RefuseResult,
} from "../ports";
import { MISSIONS_KEY, readTable, writeTable } from "./tables";
import { readItem } from "../../storage";

/** A stored mission: the fixture shape plus the reason of a refusal. The row keeps what the server holds back (the delivery name). */
export type Row = FixtureMission & { refusalReason?: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStatus = (v: unknown): v is MissionStatus =>
  typeof v === "string" && Object.hasOwn(MISSION_NEXT, v);

const isRow = (value: unknown): value is Row =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.driverId === "string" &&
  (value.kind === "pickup" || value.kind === "delivery") &&
  isStatus(value.status) &&
  (value.expiresAt === null || typeof value.expiresAt === "string") &&
  typeof value.offeredAt === "string" &&
  isObject(value.pickup) &&
  isObject(value.delivery) &&
  isObject(value.parcels);

/**
 * What the mock "server" answers for a row: no driver id, no refusal reason, and no delivery name while the mission is `proposed`
 * (the contract sends it from `accepted` on; AL05 shows no recipient name).
 */
export function toMission(row: Row): Mission {
  const mission: Partial<Row> = { ...row };
  delete mission.driverId;
  delete mission.refusalReason;
  if (row.status === "proposed")
    return { ...(mission as Mission), delivery: { ...row.delivery, name: null } };
  return mission as Mission;
}

/** `expiresAt` null: no delay is set, the offer never expires. Set and past (or unreadable): fail closed, it can no longer be answered. */
const isPastExpiry = (row: Row, at: number): boolean =>
  row.expiresAt !== null && !(Date.parse(row.expiresAt) > at);

/** The live states of the list (contract `GET /v1/missions`); a proposed mission past its delay is no longer live. */
const isLive = (row: Row, at: number): boolean =>
  row.status === "accepted" ||
  row.status === "arrived" ||
  (row.status === "proposed" && !isPastExpiry(row, at));

/** The mock server's clock is the app clock: no skew. */
const serverNow = () => new Date(now()).toISOString();
const refused = (
  reason: MissionRefusal,
): { ok: false; reason: MissionRefusal; serverNow: string } => ({
  ok: false,
  reason,
  serverNow: serverNow(),
});
const refusedAnswer = (id: string): RefuseResult => ({
  ok: true,
  refused: { id, status: "refused" },
  serverNow: serverNow(),
});

/**
 * The missions table seeds itself with the fixtures when it was never stored (key absent). Storing `{}` makes an empty
 * table (the empty state), and removing the key brings the fixtures back: a limit of a client-only mock.
 */
export function loadMissions(): Map<string, Row> {
  if (readItem(MISSIONS_KEY) === null) {
    const seeded = new Map(FIXTURE_MISSIONS.map((m) => [m.id, m] as const));
    writeTable(MISSIONS_KEY, seeded);
    return seeded;
  }
  return readTable(MISSIONS_KEY, isRow);
}

const byOldestOffer = (a: Row, b: Row) =>
  Date.parse(a.offeredAt) - Date.parse(b.offeredAt) || a.id.localeCompare(b.id);

export function createMockMissionPort(
  auth: Pick<DriverAuthPort, "currentSession">,
  duty: Pick<DutyPort, "get">,
): MissionPort {
  // RV-19: only the signed-in driver reads or changes anything. The mission's owner is read from the stored row.
  const signedIn = () => auth.currentSession()?.driverId ?? null;

  /** The mission of the signed-in driver, or null (unknown id and another driver's mission look the same). */
  function ownRow(
    missionId: string,
  ): { driverId: string; missions: Map<string, Row>; row: Row } | null {
    const driverId = signedIn();
    if (driverId === null) return null;
    const missions = loadMissions();
    const row = missions.get(missionId);
    return row === undefined || row.driverId !== driverId ? null : { driverId, missions, row };
  }

  /**
   * The checks both writes share, in the contract's order, after the replay by state: `expired` (status `expired`, or a set delay
   * that has passed), then `notOffered` (any other state than `proposed`). Null when the mission can be answered.
   */
  function notAnswerable(row: Row, at: number): MissionRefusal | null {
    if (row.status === "expired" || (row.status === "proposed" && isPastExpiry(row, at)))
      return "expired";
    return row.status === "proposed" ? null : "notOffered";
  }

  function save(missions: Map<string, Row>, next: Row): boolean {
    return writeTable(MISSIONS_KEY, new Map(missions).set(next.id, next));
  }

  const liveFor = (driverId: string, at: number) =>
    [...loadMissions().values()]
      .filter((m) => m.driverId === driverId && isLive(m, at))
      .sort(byOldestOffer);

  return {
    async list(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      return { missions: liveFor(driverId, now()).map(toMission), serverNow: serverNow() };
    },

    async offers(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      // LIV-02: no offer is shown while off duty.
      if (!(await duty.get(driverId)).onDuty) return { missions: [], serverNow: serverNow() };
      const missions = liveFor(driverId, now())
        .filter((m) => m.status === "proposed")
        .map(toMission);
      return { missions, serverNow: serverNow() };
    },

    async accept(missionId) {
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { driverId, missions, row } = own;
      // Replay by state, checked first: already accepted answers ok again (even after the expiry or off duty), nothing is written.
      if (row.status === "accepted")
        return { ok: true, mission: toMission(row), serverNow: serverNow() };
      const at = now();
      // RV-05: checked again on every submit, whatever the screen still shows.
      const refusal = notAnswerable(row, at);
      if (refusal !== null) return refused(refusal);
      if (!(await duty.get(driverId)).onDuty) return refused("offDuty");
      // RV-04: a refused move changes nothing and writes nothing.
      if (!("ok" in checkMissionMove(row, "accepted", null, [], "public")))
        return refused("notOffered");
      const next: Row = { ...row, status: "accepted" };
      if (!save(missions, next)) return refused("unavailable");
      return { ok: true, mission: toMission(next), serverNow: serverNow() };
    },

    async arrived(missionId) {
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { missions, row } = own;
      // Replay: already arrived answers ok again. The mock keeps no event ids (the server does), so `eventReused` never happens here.
      if (row.status === "arrived")
        return { ok: true, mission: toMission(row), serverNow: serverNow() };
      if (!("ok" in checkMissionMove(row, "arrived", null, [], "public")))
        return refused("illegalMove");
      const next: Row = { ...row, status: "arrived" };
      if (!save(missions, next)) return refused("unavailable");
      return { ok: true, mission: toMission(next), serverNow: serverNow() };
    },

    async refuse(missionId, rawReason) {
      const reason = cleanRefusalReason(rawReason);
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { missions, row } = own;
      // Replay by state, checked first: already refused answers ok again, nothing is written.
      if (row.status === "refused") return refusedAnswer(row.id);
      if (reason === null) return refused("invalidReason");
      const refusal = notAnswerable(row, now());
      if (refusal !== null) return refused(refusal);
      if (!("ok" in checkMissionMove(row, "refused", null, [], "public")))
        return refused("notOffered");
      const next: Row = { ...row, status: "refused", refusalReason: reason };
      if (!save(missions, next)) return refused("unavailable");
      return refusedAnswer(next.id);
    },

    async expireDue(at) {
      const missions = loadMissions();
      const next = new Map(missions);
      const expired: string[] = [];
      for (const row of missions.values()) {
        if (row.status !== "proposed" || !isPastExpiry(row, at)) continue;
        if (!("ok" in checkMissionMove(row, "expired", null, [], "public"))) continue;
        next.set(row.id, { ...row, status: "expired" });
        expired.push(row.id);
      }
      if (expired.length === 0) return [];
      if (!writeTable(MISSIONS_KEY, next)) throw new Error("storage refused the write");
      return expired;
    },
  };
}
