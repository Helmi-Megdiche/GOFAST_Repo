import {
  FAILURE_REASONS,
  MISSION_NEXT,
  checkMissionMove,
  cleanRefusalReason,
  type MissionStatus,
} from "@fastgo/domain";
import { now } from "../../clock";
import { proofKinds } from "../../delivery-proof";
import {
  DELIVERY_ITERATIONS,
  DELIVERY_SALT,
  DELIVERY_SECRETS,
  FIXTURE_MISSIONS,
  type FixtureMission,
} from "../fixtures/missions";
import type {
  AgentAskResult,
  AgentRefusal,
  AgentValidation,
  DriverAuthPort,
  DutyPort,
  Mission,
  MissionPort,
  MissionRefusal,
  PhotoResult,
  ProofOutcome,
  ProofRefusal,
  ProofRejectReason,
  RefuseResult,
} from "../ports";
import { recordMissionCash } from "./cash";
import {
  AGENT_HOLD_KEY,
  MISSIONS_KEY,
  OFFLINE_KEY,
  PHOTOS_KEY,
  readTable,
  writeTable,
} from "./tables";
import { readItem } from "../../storage";

/**
 * R401: wrong codes allowed for a parcel (the phone's offline wrongs and the online ones share the count), then the parcel goes to an agent.
 * PROVISIONAL, Helmi 15 Dec: the cahier gives no value ([À FIXER], GOFAST decides; the contract: "a server setting with no value").
 * It lives in the mock only, never in `packages/domain`: the real limit is the server's setting.
 */
export const R401_MAX_WRONG_CODES = 5;
/** The offline check of the mock is valid 12 hours (the contract's provisional value, `OfflineCheck`). */
const OFFLINE_VALID_MS = 12 * 3_600_000;

/**
 * A stored mission: the fixture shape plus the reason of a refusal and, once the pickup is over, its event (id, and the barcodes taken).
 * The row keeps what the server holds back (the delivery name, and the parcels of an offer).
 */
type ParcelRow = {
  status: "in_transit" | "handed_over" | "delivery_failed";
  /** The wrong codes counted for R401 (offline reports and online tries). */
  wrong: number;
  /** R401 gate: the parcel answers `agentRequired` to any further proof but a validated signature and photo. */
  gated: boolean;
  /** LIV-07: the request for an agent on this mission. `reads` counts the mission reads since the ask. */
  agent?: AgentValidation & { reads: number };
};
/** The mock agent validates on this read after the ask: the first one still shows the wait. */
const AGENT_VALIDATES_AT_READ = 2;
/** What a replayed proof answers again (the first verdict). */
type StoredVerdict =
  | { kind: "answer"; status: "verified" | "rejected"; reason: ProofRejectReason | null }
  | { kind: "codeInvalid"; attemptsLeft: number }
  | { kind: "agentRequired" };
type DeliveryEvent =
  | { type: "proof"; refId: string; occurredAt: string; verdict: StoredVerdict }
  | { type: "deliveryFailed"; refId: string; occurredAt: string };

export type Row = FixtureMission & {
  /** LIV-06: the delivery parcels' state, by parcel id. A parcel with no entry is `in_transit` with no wrong code. */
  deliveryParcels?: Record<string, ParcelRow>;
  /** LIV-06: the delivery events this mission took (proofs and `deliveryFailed`), by event id, for the replay by event. */
  deliveryEvents?: Record<string, DeliveryEvent>;
  refusalReason?: string;
  endEventId?: string;
  endEventType?: "pickedUp" | "pickupFailed";
  endEventAt?: string;
  taken?: string[];
  /** R304, set by a test only: the answer to `pickedUp` says the delivery is not offered. */
  deliveryOffered?: false;
  /** Tests only: the cash of each parcel, taken off what the finish records when the parcel failed. Never sent to the screens. */
  parcelCash?: Record<string, number>;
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

const offered = (row: Row) =>
  row.deliveryOffered === false ? { deliveryOffered: false as const } : {};

/**
 * What the mock "server" answers for a row: no driver id, no refusal reason, and no delivery name or shared position (SUI-03) while the mission is `proposed`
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
  delete mission.deliveryOffered;
  delete mission.parcelCash;
  delete mission.deliveryParcels;
  delete mission.deliveryEvents;
  // An offer shows the totals only: the contract sends `items` from `accepted` on.
  if (row.status === "proposed")
    return {
      ...(mission as Mission),
      items: [],
      delivery: { ...row.delivery, name: null, recipientPosition: null },
    };
  return {
    ...(mission as Mission),
    items: row.items.map((i) => {
      const agent = row.deliveryParcels?.[i.parcelId]?.agent;
      return {
        ...i,
        outcome: outcomeOf(row, i.parcelId),
        offlineCheck: offlineCheckOf(row, i.parcelId),
        agentValidation: agent
          ? { requestedAt: agent.requestedAt, validatedAt: agent.validatedAt }
          : null,
      };
    }),
  };
}

function outcomeOf(row: Row, parcelId: string): Mission["items"][number]["outcome"] {
  if (row.kind !== "delivery") return null;
  const status = row.deliveryParcels?.[parcelId]?.status;
  if (status === "handed_over") return "delivered";
  return status === "delivery_failed" ? "failed" : null;
}

/**
 * R402: the check of a parcel of an `accepted` or `arrived` delivery, while the parcel is `in_transit` with attempts left (the contract
 * sends none otherwise). Built from the fixture secrets at the mock server's time; a parcel with no secret has none.
 */
function offlineCheckOf(row: Row, parcelId: string): Mission["items"][number]["offlineCheck"] {
  const secret = DELIVERY_SECRETS[parcelId];
  const parcel = row.deliveryParcels?.[parcelId];
  const left = R401_MAX_WRONG_CODES - (parcel?.wrong ?? 0);
  if (
    secret === undefined ||
    row.kind !== "delivery" ||
    (row.status !== "accepted" && row.status !== "arrived") ||
    (parcel !== undefined && (parcel.status !== "in_transit" || parcel.gated)) ||
    left < 1
  )
    return null;
  return {
    alg: "pbkdf2-sha256-t8",
    salt: DELIVERY_SALT,
    iterations: DELIVERY_ITERATIONS,
    fingerprint: secret.fingerprint,
    maxAttempts: left,
    validUntil: new Date(now() + OFFLINE_VALID_MS).toISOString(),
  };
}

/** Dev switch (e2e): the network is "down" for the writes the phone's queue sends (LIV-10). */
const mockOffline = () => readItem(OFFLINE_KEY) === "1";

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
      if (row.driverId === driverId && row.deliveryEvents?.[event.eventId] !== undefined)
        return "reused";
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

  /**
   * The event id of a delivery proof or `deliveryFailed`, scoped to this driver: free, the replay (same type, id of the parcel or mission,
   * and `occurred_at`) with its first verdict, or reused for anything else (also by a pickup event).
   */
  function deliveryEventUse(
    missions: Map<string, Row>,
    driverId: string,
    eventId: string,
    type: DeliveryEvent["type"],
    refId: string,
    occurredAt: string,
  ): { use: "free" } | { use: "reused" } | { use: "replay"; event: DeliveryEvent } {
    for (const row of missions.values()) {
      if (row.driverId !== driverId) continue;
      const event = row.deliveryEvents?.[eventId];
      if (event !== undefined)
        return event.type === type && event.refId === refId && event.occurredAt === occurredAt
          ? { use: "replay", event }
          : { use: "reused" };
      if (row.endEventId === eventId) return { use: "reused" };
    }
    return { use: "free" };
  }

  /**
   * FIN-06: a mission that finishes with cash puts its line on the driver's open session (collected as expected, like the API does at the
   * finish, 0052). Not after a failed pickup, nor a delivery with no parcel handed over. Once per mission.
   */
  function recordCash(previous: Row | undefined, next: Row): boolean {
    if (previous === undefined || previous.status === "finished" || next.status !== "finished")
      return true;
    if (next.cashMillimes === null || next.cashMillimes <= 0) return true;
    if (next.endEventType === "pickupFailed") return true;
    const handed = Object.entries(next.deliveryParcels ?? {}).find(
      ([, p]) => p.status === "handed_over",
    );
    if (next.kind === "delivery" && handed === undefined) return true;
    // Like the server: the cash of a failed parcel is not recorded.
    const lost = Object.entries(next.parcelCash ?? {}).reduce(
      (sum, [parcelId, millimes]) =>
        next.deliveryParcels?.[parcelId]?.status === "delivery_failed" ? sum + millimes : sum,
      0,
    );
    const cashMillimes = next.cashMillimes - lost;
    if (cashMillimes <= 0) return true;
    return recordMissionCash({
      driverId: next.driverId,
      missionId: next.id,
      trackingCode: next.trackingCode,
      kind: next.kind,
      cashMillimes,
      parcelId: handed?.[0] ?? null,
    });
  }

  function save(missions: Map<string, Row>, next: Row): boolean {
    if (!recordCash(missions.get(next.id), next)) return false;
    return writeTable(MISSIONS_KEY, new Map(missions).set(next.id, next));
  }

  const liveFor = (driverId: string, at: number) =>
    [...loadMissions().values()]
      .filter((m) => m.driverId === driverId && isLive(m, at))
      .sort(byOldestOffer);

  /** The mock agent: counts the reads of each waiting request and validates it, unless the dev switch holds it back. */
  function agentAnswers(driverId: string) {
    const missions = loadMissions();
    let changed = false;
    for (const row of missions.values()) {
      if (row.driverId !== driverId || row.status !== "arrived") continue;
      for (const parcel of Object.values(row.deliveryParcels ?? {})) {
        const agent = parcel.agent;
        if (agent === undefined || agent.validatedAt !== null) continue;
        agent.reads += 1;
        if (agent.reads >= AGENT_VALIDATES_AT_READ && readItem(AGENT_HOLD_KEY) !== "1")
          agent.validatedAt = serverNow();
        changed = true;
      }
    }
    if (changed) writeTable(MISSIONS_KEY, missions);
  }

  return {
    async list(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      agentAnswers(driverId);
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
      if (mockOffline()) return refused("offline");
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
      if (mockOffline()) return refused("offline");
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { driverId, missions, row } = own;
      // The contract answers `illegalMove` for a mission never accepted before it looks at the event id.
      if (NEVER_ACCEPTED.includes(row.status)) return refused("illegalMove");
      // Replay by event: the same id, mission, type and time answers ok again, nothing is written. Any other use of the id is refused.
      const use = endEventUse(missions, driverId, missionId, "pickedUp", event);
      if (use === "reused") return refused("eventReused");
      if (use === "replay")
        return { ok: true, mission: toMission(row), serverNow: serverNow(), ...offered(row) };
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
      return { ok: true, mission: toMission(next), serverNow: serverNow(), ...offered(next) };
    },

    async uploadPhoto(missionId, file, key): Promise<PhotoResult> {
      if (mockOffline()) return { ok: false, reason: "unavailable", offline: true };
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
      if (mockOffline()) return refused("offline");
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

    async requestAgentValidation(missionId, parcelId): Promise<AgentAskResult> {
      const no = (reason: AgentRefusal) => ({ ok: false, reason, serverNow: serverNow() }) as const;
      if (mockOffline()) return no("offline");
      if (signedIn() === null) return no("sessionEnded");
      const own = ownRow(missionId);
      if (
        own === null ||
        own.row.kind !== "delivery" ||
        !own.row.items.some((i) => i.parcelId === parcelId)
      )
        return no("notFound");
      const { missions, row } = own;
      const parcel: ParcelRow = row.deliveryParcels?.[parcelId] ?? {
        status: "in_transit",
        wrong: 0,
        gated: false,
      };
      if (row.status !== "arrived" || parcel.status !== "in_transit") return no("illegalMove");
      const agent = parcel.agent ?? { requestedAt: serverNow(), validatedAt: null, reads: 0 };
      const next: Row = {
        ...row,
        deliveryParcels: { ...row.deliveryParcels, [parcelId]: { ...parcel, agent } },
      };
      if (!save(missions, next)) return no("unavailable");
      const { requestedAt, validatedAt } = agent;
      return { ok: true, validation: { requestedAt, validatedAt }, serverNow: serverNow() };
    },

    async submitProof(missionId, parcelId, request): Promise<ProofOutcome> {
      const out = (reason: Exclude<ProofRefusal, "codeInvalid">): ProofOutcome => ({
        ok: false,
        reason,
        serverNow: serverNow(),
      });
      // 1. The shape (400): a `photo` proof needs the position; the time is not ahead of the server.
      if (request.proof.kind === "photo" && request.position === undefined)
        return out("positionRequired");
      const capturedAt = Date.parse(request.occurredAt);
      if (Number.isNaN(capturedAt) || capturedAt > now()) return out("invalidTime");
      if (request.proof.kind === "code" && !/^[0-9]{4}$/.test(request.proof.code))
        return out("invalidRequest");
      if (mockOffline()) return out("offline");
      const own = ownRow(missionId);
      // 2. 404: the parcel is one of this driver's delivery missions.
      if (own === null || !own.row.items.some((i) => i.parcelId === parcelId))
        return out("notFound");
      const { driverId, missions, row } = own;
      if (row.kind !== "delivery") return out("notFound");
      // 3. 4. Replay by event, or the id was used for something else.
      const used = deliveryEventUse(
        missions,
        driverId,
        request.eventId,
        "proof",
        parcelId,
        request.occurredAt,
      );
      if (used.use === "reused") return out("eventReused");
      if (used.use === "replay" && used.event.type === "proof") {
        const v = used.event.verdict;
        if (v.kind === "codeInvalid")
          return {
            ok: false,
            reason: "codeInvalid",
            attemptsLeft: v.attemptsLeft,
            serverNow: serverNow(),
          };
        if (v.kind === "agentRequired") return out("agentRequired");
        return {
          ok: true,
          status: v.status,
          reason: v.reason,
          missionStatus: row.status,
          serverNow: serverNow(),
        };
      }
      const proof = request.proof;
      // 4a. The images: of this mission, unused, and not the same twice.
      const photos = readTable(PHOTOS_KEY, isPhotoRow);
      const photoIds =
        proof.kind === "photo"
          ? [proof.photoId]
          : proof.kind === "signatureAndPhoto"
            ? [proof.signaturePhotoId, proof.photoId]
            : [];
      if (
        new Set(photoIds).size !== photoIds.length ||
        photoIds.some((id) => {
          const photo = photos.get(id);
          return photo === undefined || photo.missionId !== missionId || photo.used;
        })
      )
        return out("photoUsed");
      // 4b. The kind the level does not take. An agent's validation of this parcel on this mission allows `signatureAndPhoto`, also
      // behind the R401 gate (which answers `agentRequired`, step 6, for everything else) and, used or not, on a parcel already settled,
      // which the state step then answers. The mock never has a used validation on a parcel still in transit.
      const held = row.deliveryParcels?.[parcelId];
      const byAgent = proof.kind === "signatureAndPhoto" && Boolean(held?.agent?.validatedAt);
      const behindGate = held !== undefined && (held.gated || held.wrong >= R401_MAX_WRONG_CODES);
      if (!behindGate && !byAgent && !proofKinds(row.proofLevel).includes(proof.kind))
        return out("proofKindNotAllowed");
      // 5. The state: online, the mission must be `arrived` and the parcel `in_transit`.
      const parcels = { ...(row.deliveryParcels ?? {}) };
      const parcel: ParcelRow = parcels[parcelId] ?? {
        status: "in_transit",
        wrong: 0,
        gated: false,
      };
      // 5. As the server: a signature and photo for a parcel already settled on an arrived mission is stored and rejected.
      const late =
        proof.kind !== "code" && row.status === "arrived" && parcel.status !== "in_transit";
      if (!late && (row.status !== "arrived" || parcel.status !== "in_transit"))
        return out("illegalMove");
      const store = (
        nextParcel: ParcelRow,
        verdict: StoredVerdict,
        photosUsed: boolean,
      ): boolean => {
        parcels[parcelId] = nextParcel;
        const settled = row.items.every(
          (i) => (parcels[i.parcelId]?.status ?? "in_transit") !== "in_transit",
        );
        const next: Row = {
          ...row,
          status: settled ? "finished" : row.status,
          deliveryParcels: parcels,
          deliveryEvents: {
            ...row.deliveryEvents,
            [request.eventId]: {
              type: "proof",
              refId: parcelId,
              occurredAt: request.occurredAt,
              verdict,
            },
          },
        };
        if (photosUsed) {
          const marked = new Map(photos);
          for (const id of photoIds) marked.set(id, { ...photos.get(id)!, used: true });
          if (!writeTable(PHOTOS_KEY, marked)) return false;
        }
        return save(missions, next);
      };
      const answer = (
        status: "verified" | "rejected",
        reason: ProofRejectReason | null,
        finished: boolean,
      ): ProofOutcome => ({
        ok: true,
        status,
        reason,
        missionStatus: finished ? "finished" : row.status,
        serverNow: serverNow(),
      });
      const finishedAfter = (self: ParcelRow["status"]) =>
        row.items.every(
          (i) =>
            (i.parcelId === parcelId ? self : (parcels[i.parcelId]?.status ?? "in_transit")) !==
            "in_transit",
        );
      if (late) {
        if (!store(parcel, { kind: "answer", status: "rejected", reason: "missionEnded" }, true))
          return out("unavailable");
        return answer("rejected", "missionEnded", false);
      }
      // 6. The R401 gate: any further proof, before the compare.
      if (behindGate && !byAgent) return out("agentRequired");
      if (proof.kind !== "code") {
        // A photo kind compares no code and counts nothing for R401.
        if (
          !store(
            { ...parcel, status: "handed_over" },
            { kind: "answer", status: "verified", reason: null },
            true,
          )
        )
          return out("unavailable");
        return answer("verified", null, finishedAfter("handed_over"));
      }
      // 7. The code. The phone's offline wrongs join the count, then its own guess.
      const secret = DELIVERY_SECRETS[parcelId];
      const right = proof.code === (secret?.code ?? "4821");
      const reported = parcel.wrong + proof.offlineFailedAttempts;
      if (reported >= R401_MAX_WRONG_CODES) {
        // At or over the attempts the server has left: a tampered app (R404), same rejected path, the gate closes.
        const verdict: StoredVerdict = proof.checkedOffline
          ? { kind: "answer", status: "rejected", reason: "codeInvalid" }
          : { kind: "agentRequired" };
        if (!store({ ...parcel, wrong: reported, gated: true }, verdict, false))
          return out("unavailable");
        return proof.checkedOffline
          ? answer("rejected", "codeInvalid", false)
          : out("agentRequired");
      }
      if (right) {
        if (
          !store(
            { ...parcel, status: "handed_over", wrong: reported, gated: false },
            { kind: "answer", status: "verified", reason: null },
            false,
          )
        )
          return out("unavailable");
        return answer("verified", null, finishedAfter("handed_over"));
      }
      const wrong = reported + 1;
      if (proof.checkedOffline) {
        // The phone passed it (a bucket of codes) but the full check fails: 200 rejected, the gate closes (R401 gate after an offline `codeInvalid`).
        if (
          !store(
            { ...parcel, wrong, gated: true },
            { kind: "answer", status: "rejected", reason: "codeInvalid" },
            false,
          )
        )
          return out("unavailable");
        return answer("rejected", "codeInvalid", false);
      }
      const gated = wrong >= R401_MAX_WRONG_CODES;
      const left = R401_MAX_WRONG_CODES - wrong;
      if (
        !store(
          { ...parcel, wrong, gated },
          gated ? { kind: "agentRequired" } : { kind: "codeInvalid", attemptsLeft: left },
          false,
        )
      )
        return out("unavailable");
      return gated
        ? out("agentRequired")
        : { ok: false, reason: "codeInvalid", attemptsLeft: left, serverNow: serverNow() };
    },

    async deliveryFailed(missionId, failure) {
      if (mockOffline()) return refused("offline");
      const own = ownRow(missionId);
      if (own === null) return refused("notFound");
      const { driverId, missions, row } = own;
      // The contract's order: the mission's own `illegalMove`, the replay, the shape, the time, the parcels, the photos, the parcel state.
      if (NEVER_ACCEPTED.includes(row.status) || row.kind !== "delivery")
        return refused("illegalMove");
      const used = deliveryEventUse(
        missions,
        driverId,
        failure.eventId,
        "deliveryFailed",
        missionId,
        failure.occurredAt,
      );
      if (used.use === "reused") return refused("eventReused");
      if (used.use === "replay")
        return { ok: true, mission: toMission(row), serverNow: serverNow() };
      if (row.status !== "arrived") return refused("illegalMove");
      const ids = failure.parcels.map((p) => p.parcelId);
      if (
        ids.length === 0 ||
        new Set(ids).size !== ids.length ||
        failure.parcels.some((p) => !FAILURE_REASONS.includes(p.reasonCode))
      )
        return refused("invalidRequest");
      if (
        failure.parcels.some((p) => p.reasonCode === "other" && (p.reasonNote ?? "").trim() === "")
      )
        return refused("reasonNoteRequired");
      const capturedAt = Date.parse(failure.occurredAt);
      if (Number.isNaN(capturedAt) || capturedAt > now()) return refused("invalidTime");
      const known = new Set(row.items.map((i) => i.parcelId));
      if (ids.some((id) => !known.has(id))) return refused("unknownParcel");
      const photos = readTable(PHOTOS_KEY, isPhotoRow);
      const photoIds = failure.parcels.map((p) => p.photoId);
      if (
        new Set(photoIds).size !== photoIds.length ||
        photoIds.some((id) => {
          const photo = photos.get(id);
          return photo === undefined || photo.missionId !== missionId || photo.used;
        })
      )
        return refused("photoUsed");
      const parcels = { ...(row.deliveryParcels ?? {}) };
      if (ids.some((id) => (parcels[id]?.status ?? "in_transit") !== "in_transit"))
        return refused("parcelState");
      for (const p of failure.parcels) {
        const before = parcels[p.parcelId] ?? { status: "in_transit", wrong: 0, gated: false };
        parcels[p.parcelId] = {
          ...before,
          status: "delivery_failed",
          wrong: before.wrong + p.offlineFailedAttempts,
        };
      }
      const settled = row.items.every(
        (i) => (parcels[i.parcelId]?.status ?? "in_transit") !== "in_transit",
      );
      const next: Row = {
        ...row,
        status: settled ? "finished" : row.status,
        deliveryParcels: parcels,
        deliveryEvents: {
          ...row.deliveryEvents,
          [failure.eventId]: {
            type: "deliveryFailed",
            refId: missionId,
            occurredAt: failure.occurredAt,
          },
        },
      };
      const marked = new Map(photos);
      for (const id of photoIds) marked.set(id, { ...photos.get(id)!, used: true });
      if (!writeTable(PHOTOS_KEY, marked)) return refused("unavailable");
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
