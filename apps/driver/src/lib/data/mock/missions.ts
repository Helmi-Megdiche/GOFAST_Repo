import {
  FAILURE_REASONS,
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
  PhotoResult,
  RefuseResult,
} from "../ports";
import { MISSIONS_KEY, PHOTOS_KEY, readTable, writeTable } from "./tables";
import { readItem } from "../../storage";

/**
 * A stored mission: the fixture shape plus the reason of a refusal and, once the pickup is over, its event (id, and the barcodes taken).
 * The row keeps what the server holds back (the delivery name, and the parcels of an offer).
 */
export type Row = FixtureMission & {
  refusalReason?: string;
  endEventId?: string;
  endEventType?: "pickedUp" | "pickupFailed";
  endEventAt?: string;
  taken?: string[];
};

/** A stored photo (R502): the mission it was uploaded for, the key of the upload, and whether an event used it. */
type PhotoRow = { missionId: string; key: string; used: boolean };
const isPhotoRow = (v: unknown): v is PhotoRow =>
  isObject(v) &&
  typeof v.missionId === "string" &&
  typeof v.key === "string" &&
  typeof v.used === "boolean";

/** The contract's limit for one photo (`MissionPhotoInput`): jpeg or png, 5 MB at most. */
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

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
  delete mission.endEventId;
  delete mission.endEventType;
  delete mission.endEventAt;
  delete mission.taken;
  // An offer shows the totals only: the contract sends `items` from `accepted` on.
  if (row.status === "proposed")
    return { ...(mission as Mission), items: [], delivery: { ...row.delivery, name: null } };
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

/** The states before an acceptance: the contract answers `illegalMove` to an event on them, before the replay check. */
const NEVER_ACCEPTED: readonly string[] = ["proposed", "refused", "expired"];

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
   * The contract's event id check, before the state check: an id already used by a finished mission is a replay only for the same
   * mission, type and `occurred_at`; any other use is `eventReused` (409). Event ids are scoped per driver: only this driver's
   * missions are read.
   */
  function endEventUse(
    missions: Map<string, Row>,
    driverId: string,
    missionId: string,
    type: "pickedUp" | "pickupFailed",
    event: { eventId: string; occurredAt: string },
  ): "free" | "replay" | "reused" {
    for (const row of missions.values()) {
      if (row.driverId !== driverId || row.endEventId !== event.eventId) continue;
      return row.id === missionId &&
        row.endEventType === type &&
        row.endEventAt === event.occurredAt
        ? "replay"
        : "reused";
    }
    return "free";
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

    async pickedUp(missionId, event) {
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { driverId, missions, row } = own;
      // The contract answers `illegalMove` for a mission never accepted before it looks at the event id.
      if (NEVER_ACCEPTED.includes(row.status)) return refused("illegalMove");
      // Replay by event: the same id, mission, type and time answers ok again, nothing is written. Any other use of the id is refused.
      const use = endEventUse(missions, driverId, missionId, "pickedUp", event);
      if (use === "reused") return refused("eventReused");
      if (use === "replay") return { ok: true, mission: toMission(row), serverNow: serverNow() };
      if (
        row.kind !== "pickup" ||
        !("ok" in checkMissionMove(row, "finished", null, ["taken"], "public"))
      )
        return refused("illegalMove");
      const known = new Set(row.items.map((i) => i.barcode));
      const barcodes = [...new Set(event.barcodes)];
      // An empty list is a shape error (400, then `unavailable`) in the contract; the screen never sends it.
      if (barcodes.length === 0 || !barcodes.every((b) => known.has(b)))
        return refused("unknownBarcode");
      // R502 / regles.md line 53: the parcels not scanned are cancelled, the scanned ones are taken. The mission is finished.
      const next: Row = {
        ...row,
        status: "finished",
        endEventId: event.eventId,
        endEventType: "pickedUp",
        endEventAt: event.occurredAt,
        taken: barcodes,
      };
      if (!save(missions, next)) return refused("unavailable");
      return { ok: true, mission: toMission(next), serverNow: serverNow() };
    },

    async uploadPhoto(missionId, file, key): Promise<PhotoResult> {
      // The contract checks the file (400) before the mission (404).
      if ((file.type !== "image/jpeg" && file.type !== "image/png") || file.size > PHOTO_MAX_BYTES)
        return { ok: false, reason: "invalidPhoto" };
      const own = ownRow(missionId);
      if (own === null) return { ok: false, reason: "notFound" };
      const photos = readTable(PHOTOS_KEY, isPhotoRow);
      // Replay of the key, before any state check: the first answer again, no second photo.
      for (const [id, photo] of photos)
        if (photo.key === key && photo.missionId === missionId) return { ok: true, photoId: id };
      const { status } = own.row;
      if (status === "finished") return { ok: false, reason: "missionEnded" };
      if (status !== "accepted" && status !== "arrived")
        return { ok: false, reason: "illegalMove" };
      const photoId = crypto.randomUUID();
      const next = new Map(photos).set(photoId, { missionId, key, used: false });
      return writeTable(PHOTOS_KEY, next)
        ? { ok: true, photoId }
        : { ok: false, reason: "unavailable" };
    },

    async pickupFailed(missionId, failure) {
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { driverId, missions, row } = own;
      if (NEVER_ACCEPTED.includes(row.status)) return refused("illegalMove");
      const use = endEventUse(missions, driverId, missionId, "pickupFailed", failure);
      if (use === "reused") return refused("eventReused");
      if (use === "replay") return { ok: true, mission: toMission(row), serverNow: serverNow() };
      if (row.kind !== "pickup" || row.status !== "arrived") return refused("illegalMove");
      if (!FAILURE_REASONS.includes(failure.reasonCode)) return refused("unavailable");
      if (failure.reasonCode === "other" && (failure.reasonNote ?? "").trim() === "")
        return refused("reasonNoteRequired");
      const photos = readTable(PHOTOS_KEY, isPhotoRow);
      const photo = photos.get(failure.photoId);
      if (photo === undefined || photo.missionId !== missionId || photo.used)
        return refused("photoUsed");
      const next: Row = {
        ...row,
        status: "finished",
        endEventId: failure.eventId,
        endEventType: "pickupFailed",
        endEventAt: failure.occurredAt,
      };
      if (!writeTable(PHOTOS_KEY, new Map(photos).set(failure.photoId, { ...photo, used: true })))
        return refused("unavailable");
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
