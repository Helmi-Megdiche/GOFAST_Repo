import {
  MISSION_ACCEPT_DELAY_S,
  MISSION_NEXT,
  checkMissionMove,
  cleanRefusalReason,
  randomTrackingCode,
  type MissionStatus,
} from "@fastgo/domain";
import { now } from "../../clock";
import { FIXTURE_MISSIONS, OFFER_STOPS, type FixtureMission } from "../fixtures/missions";
import type {
  DriverAuthPort,
  DriverEvent,
  DutyPort,
  Mission,
  MissionPort,
  MissionRefusal,
  MissionResult,
} from "../ports";
import { MISSIONS_KEY, MISSION_EVENTS_KEY, readTable, writeTable } from "./tables";
import { readItem } from "../../storage";

type Row = FixtureMission;
type EventRow = {
  driverId: string;
  missionId: string;
  action: "accept" | "refuse" | "expire";
  /** The whole body the phone sent, as text: a repeat of the id with another body is refused. */
  fingerprint: string;
  from: MissionStatus;
  to: MissionStatus;
  reason: string | null;
  occurredAt: string;
  receivedAt: string;
  /** The answer given the first time: a repeat gets it again. */
  answer: Mission;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStatus = (v: unknown): v is MissionStatus =>
  typeof v === "string" && Object.hasOwn(MISSION_NEXT, v);

const isRow = (value: unknown): value is Row =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.driverId === "string" &&
  (value.kind === "pickup" || value.kind === "delivery") &&
  isStatus(value.status) &&
  typeof value.expiresAt === "string" &&
  typeof value.offeredAt === "string" &&
  isObject(value.pickup) &&
  isObject(value.delivery) &&
  isObject(value.parcels);

const isEventRow = (value: unknown): value is EventRow =>
  isObject(value) &&
  typeof value.fingerprint === "string" &&
  typeof value.missionId === "string" &&
  typeof value.driverId === "string" &&
  isObject(value.answer);

function toMission(row: Row): Mission {
  const mission: Partial<Row> = { ...row };
  delete mission.driverId;
  return mission as Mission;
}

/** Past `expiresAt` (or an unreadable date): fail closed, the mission can no longer be answered. */
const isPastExpiry = (row: Row, at: number): boolean => !(Date.parse(row.expiresAt) > at);

const refused = (reason: MissionRefusal): MissionResult => ({ ok: false, reason });

/**
 * The missions table seeds itself with the fixtures when it was never stored (key absent). Storing `{}` makes an empty
 * table (the empty state), and removing the key brings the fixtures back: a limit of a client-only mock.
 */
function loadMissions(): Map<string, Row> {
  if (readItem(MISSIONS_KEY) === null) {
    const seeded = new Map(FIXTURE_MISSIONS.map((m) => [m.id, m] as const));
    writeTable(MISSIONS_KEY, seeded);
    return seeded;
  }
  return readTable(MISSIONS_KEY, isRow);
}

const byOldestOffer = (a: Row, b: Row) =>
  Date.parse(a.offeredAt) - Date.parse(b.offeredAt) || a.id.localeCompare(b.id);

export type SendTestOfferResult =
  { ok: true; mission: Mission } | { ok: false; reason: "notFound" | "offDuty" | "unavailable" };

export type MockMissionPort = MissionPort & {
  /** Dev only (the "send a new offer" button): offers a new mission to this driver. Nothing is offered while off duty. */
  sendTestOffer(driverId: string): Promise<SendTestOfferResult>;
};

export function createMockMissionPort(
  auth: Pick<DriverAuthPort, "currentSession">,
  duty: Pick<DutyPort, "get">,
): MockMissionPort {
  // RV-19: only the signed-in driver reads or changes anything. The mission's owner is read from the stored row.
  const signedIn = () => auth.currentSession()?.driverId ?? null;

  /**
   * Writes the missions and the events together. If the second write fails the first is put back, so a failed write
   * changes nothing (an event that says "applied" is never stored without the mission change).
   */
  function commit(
    missions: Map<string, Row>,
    previous: Map<string, Row>,
    events: Map<string, EventRow>,
  ): boolean {
    if (!writeTable(MISSIONS_KEY, missions)) return false;
    if (writeTable(MISSION_EVENTS_KEY, events)) return true;
    writeTable(MISSIONS_KEY, previous);
    return false;
  }

  async function answer(
    action: "accept" | "refuse",
    missionId: string,
    event: DriverEvent,
    rawReason: string | null,
  ): Promise<MissionResult> {
    const driverId = signedIn();
    if (driverId === null) return refused("notFound");
    if (!UUID.test(event.eventId) || Number.isNaN(Date.parse(event.occurredAt)))
      return refused("invalidEvent");
    let reason: string | null = null;
    if (action === "refuse") {
      reason = cleanRefusalReason(rawReason ?? "");
      if (reason === null) return refused("invalidReason");
    }

    const fingerprint = JSON.stringify([driverId, action, missionId, reason, event.occurredAt]);
    const events = readTable(MISSION_EVENTS_KEY, isEventRow);
    const seen = events.get(event.eventId);
    // R402: an event id already received changes nothing and gets the first answer; another body with that id is refused.
    if (seen !== undefined)
      return seen.fingerprint === fingerprint
        ? { ok: true, mission: seen.answer }
        : refused("eventReused");

    const missions = loadMissions();
    const row = missions.get(missionId);
    if (row === undefined || row.driverId !== driverId) return refused("notFound");

    const at = now();
    // RV-05: checked again on every submit, whatever the screen still shows.
    if (row.status === "proposed" && isPastExpiry(row, at)) return refused("expired");
    if (action === "accept" && !(await duty.get(driverId)).onDuty) return refused("offDuty");

    const to: MissionStatus = action === "accept" ? "accepted" : "refused";
    // RV-04: a refused move changes nothing and writes nothing.
    const verdict = checkMissionMove(row, to, null, [], "public");
    if (!("ok" in verdict)) return refused("illegalMove");

    const next: Row = { ...row, status: to };
    const nextMissions = new Map(missions).set(missionId, next);
    const nextEvents = new Map(events).set(event.eventId, {
      driverId,
      missionId,
      action,
      fingerprint,
      from: row.status,
      to,
      reason,
      occurredAt: event.occurredAt,
      receivedAt: new Date(at).toISOString(),
      answer: toMission(next),
    });
    if (!commit(nextMissions, missions, nextEvents)) return refused("unavailable");
    return { ok: true, mission: toMission(next) };
  }

  return {
    async list(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      return [...loadMissions().values()]
        .filter((m) => m.driverId === driverId)
        .sort(byOldestOffer)
        .map(toMission);
    },

    async offers(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      // LIV-02: no offer is shown while off duty.
      if (!(await duty.get(driverId)).onDuty) return [];
      const at = now();
      return [...loadMissions().values()]
        .filter((m) => m.driverId === driverId && m.status === "proposed" && !isPastExpiry(m, at))
        .sort(byOldestOffer)
        .map(toMission);
    },

    accept: (missionId, event) => answer("accept", missionId, event, null),
    refuse: (missionId, reason, event) => answer("refuse", missionId, event, reason),

    async expireDue(at) {
      const missions = loadMissions();
      const events = readTable(MISSION_EVENTS_KEY, isEventRow);
      const nextMissions = new Map(missions);
      const nextEvents = new Map(events);
      const expired: string[] = [];
      for (const row of missions.values()) {
        if (row.status !== "proposed" || !isPastExpiry(row, at)) continue;
        if (!("ok" in checkMissionMove(row, "expired", null, [], "public"))) continue;
        const next: Row = { ...row, status: "expired" };
        nextMissions.set(row.id, next);
        // The server makes this event itself: its id is the mission's, so it is made once.
        nextEvents.set(`expire:${row.id}`, {
          driverId: row.driverId,
          missionId: row.id,
          action: "expire",
          fingerprint: `expire:${row.id}`,
          from: "proposed",
          to: "expired",
          reason: null,
          occurredAt: row.expiresAt,
          receivedAt: new Date(at).toISOString(),
          answer: toMission(next),
        });
        expired.push(row.id);
      }
      if (expired.length === 0) return [];
      if (!commit(nextMissions, missions, nextEvents)) throw new Error("storage refused the write");
      return expired;
    },

    async sendTestOffer(driverId) {
      if (signedIn() !== driverId) return { ok: false, reason: "notFound" };
      if (!(await duty.get(driverId)).onDuty) return { ok: false, reason: "offDuty" };
      const at = now();
      const row: Row = {
        id: `mis-${crypto.randomUUID()}`,
        driverId,
        kind: "pickup",
        status: "proposed",
        trackingCode: randomTrackingCode(),
        offer: "express",
        pickup: OFFER_STOPS.pickup,
        delivery: OFFER_STOPS.delivery,
        parcels: { count: 1, size: "small", weightGrams: 2000 },
        cashMillimes: 48_500,
        proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
        offeredAt: new Date(at).toISOString(),
        expiresAt: new Date(at + MISSION_ACCEPT_DELAY_S * 1000).toISOString(),
      };
      const missions = loadMissions();
      if (!writeTable(MISSIONS_KEY, new Map(missions).set(row.id, row)))
        return { ok: false, reason: "unavailable" };
      return { ok: true, mission: toMission(row) };
    },
  };
}
