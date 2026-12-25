import type { components, paths } from "@fastgo/contract";
import { now } from "../../clock";
import { serverClock } from "../../server-clock";
import type {
  AgentAskResult,
  AgentRefusal,
  DriverAuthPort,
  DutyPort,
  Mission,
  MissionPort,
  MissionRead,
  MissionRefusal,
  MissionResult,
  MissionStop,
  PhotoResult,
  ProofOutcome,
  ProofRefusal,
  RefuseResult,
} from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

type ContractMission = components["schemas"]["Mission"];
type ContractStop = components["schemas"]["MissionStop"];

export type ApiMissionsOptions = ApiClientOptions & {
  /** The server's time as ISO UTC, for the answers that carry none in their body. Default: the shared server clock (fed by `Date`). */
  serverNow?: () => string;
  /** Default `UPLOAD_TIMEOUT_MS`: longer than the 10 s of the other routes. */
  uploadTimeoutMs?: number;
};

/**
 * The API gives a photo 60 s to arrive (PROVISIONAL.multipartReadDeadlineMs, apps/api) before the virus scan: the phone waits that long
 * plus 30 s for the answer. A shorter wait gives up on a photo the server still stores, and the replay meets 409 `busy`.
 */
export const UPLOAD_TIMEOUT_MS = 90_000;

/** Pages are 100 at most; a driver has a handful of live missions. The cap only stops a server that never ends its cursor. */
const MAX_PAGES = 10;

const toStop = (stop: ContractStop): MissionStop => ({
  name: stop.name,
  street: stop.street,
  delegation: stop.zone_name,
  note: stop.note,
  latitude: stop.latitude,
  longitude: stop.longitude,
  window: stop.window === null ? null : stop.window.end_at,
  // SUI-03: optional in the contract (an API before it omits the field).
  recipientPosition:
    stop.recipient_position === null || stop.recipient_position === undefined
      ? null
      : {
          latitude: stop.recipient_position.lat,
          longitude: stop.recipient_position.lng,
          accuracyM: stop.recipient_position.accuracy_m,
          sharedAt: stop.recipient_position.shared_at,
        },
});

const toAgentValidation = (v: components["schemas"]["AgentValidation"]) => ({
  requestedAt: v.requested_at,
  validatedAt: v.validated_at,
});

/** Contract `Mission` to the screens' `Mission`. The order id, `arrived_at` and `finished_at` are not shown by any screen yet. */
export function toMission(m: ContractMission): Mission {
  return {
    id: m.id,
    kind: m.kind,
    status: m.status,
    trackingCode: m.tracking_number,
    offer: m.service,
    pickup: toStop(m.pickup),
    delivery: toStop(m.delivery),
    parcels: { count: m.parcels.count, size: m.parcels.size, weightGrams: m.parcels.weight_grams },
    items: (m.parcels.items ?? []).map((i) => ({
      parcelId: i.parcel_id,
      barcode: i.barcode,
      // Absent from an API before the field: as if nothing was done.
      outcome: i.outcome ?? null,
      // R402: never logged, never in the web storage (the Android Keystore copy of #612 holds it). Null for a pickup, an offer, or when no attempt is left (R401).
      offlineCheck:
        i.offline_check === null || i.offline_check === undefined
          ? null
          : {
              alg: i.offline_check.alg,
              salt: i.offline_check.salt,
              iterations: i.offline_check.iterations,
              fingerprint: i.offline_check.fingerprint,
              maxAttempts: i.offline_check.max_attempts,
              validUntil: i.offline_check.valid_until,
            },
      agentValidation: i.agent_validation ? toAgentValidation(i.agent_validation) : null,
    })),
    cashMillimes: m.cash_to_collect_millimes,
    proofLevel: m.proof_level,
    offeredAt: m.offered_at,
    expiresAt: m.expires_at,
    ...(m.round
      ? {
          round: {
            roundId: m.round.round_id,
            name: m.round.name,
            startAt: m.round.start_at,
            position: m.round.position,
            stopCount: m.round.stop_count,
          },
        }
      : {}),
  };
}

type ProofBody =
  paths["/v1/parcels/{id}/proofs"]["post"]["requestBody"]["content"]["application/json"];
const toPosition = (p: { lat: number; lng: number; accuracyM: number }) => ({
  lat: p.lat,
  lng: p.lng,
  accuracy_m: p.accuracyM,
});
const isProofResult = (
  value: unknown,
  parcelId: string,
): value is components["schemas"]["ProofResult"] =>
  typeof value === "object" &&
  value !== null &&
  (value as { parcel_id?: unknown }).parcel_id === parcelId &&
  ((value as { proof_status?: unknown }).proof_status === "verified" ||
    (value as { proof_status?: unknown }).proof_status === "rejected") &&
  typeof (value as { mission_status?: unknown }).mission_status === "string";

const isMission = (value: unknown): value is ContractMission =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ContractMission).id === "string" &&
  typeof (value as ContractMission).status === "string" &&
  typeof (value as ContractMission).pickup === "object" &&
  typeof (value as ContractMission).delivery === "object" &&
  typeof (value as ContractMission).parcels === "object";

type Field = { name: string; reason: string; details?: Record<string, number> } | undefined;
const fieldOf = (error: unknown): Field => asErrorBody(error)?.error.fields[0];

/**
 * 409 STATE_CONFLICT on `status`: `expired` or `notOffered` (accept, refuse). Any other reason (`request` / `busy`: ask again) is
 * not a state of the mission: `unavailable`, never a guessed reason.
 */
function statusConflict(field: Field): MissionRefusal {
  if (field?.name === "status" && field.reason === "expired") return "expired";
  if (field?.name === "status" && field.reason === "notOffered") return "notOffered";
  return "unavailable";
}

/**
 * The API adapter of the missions (LIV-03, LIV-04, and the `arrived` event). `expireDue` does nothing: the server expires an offer (R303)
 * and the list no longer holds it. Every refusal comes from a status and a reason of the contract; any other answer is `unavailable`
 * (the phone knows nothing more). A lost answer is `unavailable` for accept and refuse (they replay by state) and `offline` for the
 * events (LIV-10: no network, the queue keeps them; the server replays by event id), so a retry is safe.
 */
export function createApiMissions(
  auth: Pick<DriverAuthPort, "currentSession">,
  duty: Pick<DutyPort, "get">,
  options: ApiMissionsOptions = {},
): MissionPort {
  const client = createApiClient(options);
  const uploadClient = createApiClient({
    ...options,
    timeoutMs: options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS,
  });
  const serverNow = options.serverNow ?? (() => new Date(serverClock.nowMs()).toISOString());
  const signedIn = () => auth.currentSession()?.driverId ?? null;

  const refusedAnswer = (reason: MissionRefusal) =>
    ({ ok: false, reason, serverNow: serverNow() }) as const;

  /** Lost answers are `unavailable`; every other thrown error is a bug and goes up. */
  async function guarded<T extends MissionResult | RefuseResult>(
    run: () => Promise<T>,
    lost: MissionRefusal = "unavailable",
  ) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof NetworkError) return refusedAnswer(lost);
      throw error;
    }
  }

  async function readLive(statuses: ("proposed" | "accepted" | "arrived")[]): Promise<MissionRead> {
    const missions: Mission[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { data, response } = await client.GET("/v1/missions", {
        params: { query: { status: statuses, limit: 100, ...(cursor ? { cursor } : {}) } },
        // The contract says repeatable (explode): `status=a&status=b`.
        querySerializer: { array: { style: "form", explode: true } },
      });
      // A failed read throws: it must not be shown as an empty list (RV-28).
      if (response.status !== 200 || !data)
        throw new Error(`missions read answered ${response.status}`);
      missions.push(...data.items.map(toMission));
      if (data.next_cursor === null) return { missions, serverNow: data.server_time };
      cursor = data.next_cursor;
    }
    throw new Error("missions read: the cursor never ended");
  }

  type EventBody =
    paths["/v1/missions/{id}/events"]["post"]["requestBody"]["content"]["application/json"];

  /** The `POST /v1/missions/{id}/events` answers, shared by every event type. A lost answer is `offline`: the same event id is sent again. */
  const postEvent = (
    missionId: string,
    body: EventBody,
    otherBadRequest: MissionRefusal = "unavailable",
    lost: MissionRefusal = "unavailable",
  ) =>
    guarded(async () => {
      const { data, response, error } = await client.POST("/v1/missions/{id}/events", {
        params: { path: { id: missionId } },
        body,
      });
      if (response.status === 200 && isMission(data))
        return {
          ok: true,
          mission: toMission(data),
          serverNow: serverNow(),
          ...(data.delivery_offered === false ? { deliveryOffered: false as const } : {}),
        };
      const field = fieldOf(error);
      switch (response.status) {
        // 401 is a lost session (AUTH_REQUIRED), not a gone mission: `unavailable` keeps the screen as it is.
        case 401:
          return refusedAnswer("unavailable");
        case 404:
          return refusedAnswer("notFound");
        case 400:
          if (field?.name === "occurred_at") return refusedAnswer("invalidTime");
          if (field?.name === "parcels" && field.reason === "unknownBarcode")
            return refusedAnswer("unknownBarcode");
          if (
            /^(parcels\[\d+\]\.)?reason_note$/.test(field?.name ?? "") &&
            field?.reason === "required"
          )
            return refusedAnswer("reasonNoteRequired");
          if (/^(parcels\[\d+\]\.)?photo_id$/.test(field?.name ?? ""))
            return refusedAnswer("photoUsed");
          if (
            /^parcels\[\d+\]\.parcel_id$/.test(field?.name ?? "") &&
            field?.reason === "unknownParcel"
          )
            return refusedAnswer("unknownParcel");
          // Any other 400 writes nothing and a retry gets the same answer: final, not `unavailable`.
          return refusedAnswer(otherBadRequest);
        case 409:
          if (field?.name === "event_id" && field.reason === "eventReused")
            return refusedAnswer("eventReused");
          if (field?.reason === "illegalMove" && field.name === "status")
            return refusedAnswer("illegalMove");
          if (field?.reason === "illegalMove" && /^parcels\[\d+\]\.status$/.test(field.name))
            // A parcel not in the state the event needs: for `deliveryFailed` it is its own refusal, the others keep `illegalMove`.
            return refusedAnswer(body.type === "deliveryFailed" ? "parcelState" : "illegalMove");
          return refusedAnswer("unavailable");
        default:
          return refusedAnswer("unavailable");
      }
    }, lost);

  return {
    async list(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      return readLive(["proposed", "accepted", "arrived"]);
    },

    async offers(driverId) {
      if (signedIn() !== driverId) throw new Error("not signed in as this driver");
      // LIV-02: no offer is shown while off duty (the list route does not hide them).
      if (!(await duty.get(driverId)).onDuty) return { missions: [], serverNow: serverNow() };
      return readLive(["proposed"]);
    },

    accept: (missionId) =>
      guarded(async () => {
        const { data, response, error } = await client.POST("/v1/missions/{id}/accept", {
          params: { path: { id: missionId } },
        });
        if (response.status === 200 && isMission(data))
          return { ok: true, mission: toMission(data), serverNow: serverNow() };
        const field = fieldOf(error);
        switch (response.status) {
          // 401 is a lost session (AUTH_REQUIRED), not a gone mission: `unavailable` keeps the offer on screen.
          case 401:
            return refusedAnswer("unavailable");
          case 404:
            return refusedAnswer("notFound");
          case 409:
            return refusedAnswer(statusConflict(field));
          case 422:
            return refusedAnswer(
              asErrorBody(error)?.error.code === "RULE_REFUSED" && field?.reason === "offDuty"
                ? "offDuty"
                : "unavailable",
            );
          default:
            return refusedAnswer("unavailable");
        }
      }),

    refuse: (missionId, reason) =>
      guarded(async () => {
        const { data, response, error } = await client.POST("/v1/missions/{id}/refuse", {
          params: { path: { id: missionId } },
          body: { reason },
        });
        if (
          response.status === 200 &&
          data &&
          typeof data.id === "string" &&
          data.status === "refused"
        )
          return { ok: true, refused: { id: data.id, status: "refused" }, serverNow: serverNow() };
        switch (response.status) {
          // 401 is a lost session (AUTH_REQUIRED), not a gone mission: `unavailable` keeps the offer on screen.
          case 401:
            return refusedAnswer("unavailable");
          case 404:
            return refusedAnswer("notFound");
          case 400:
            return refusedAnswer(
              fieldOf(error)?.name === "reason" ? "invalidReason" : "unavailable",
            );
          case 409:
            return refusedAnswer(statusConflict(fieldOf(error)));
          default:
            return refusedAnswer("unavailable");
        }
      }),

    arrived: (missionId, event) =>
      postEvent(
        missionId,
        { event_id: event.eventId, occurred_at: event.occurredAt, type: "arrived" },
        // Kept, not final: a refusal would take the proofs that wait behind it.
        "unavailable",
        "offline",
      ),

    pickedUp: (missionId, event) =>
      postEvent(
        missionId,
        {
          event_id: event.eventId,
          occurred_at: event.occurredAt,
          client_sent_at: new Date(now()).toISOString(),
          type: "pickedUp",
          parcels: event.barcodes,
        },
        "invalidRequest",
        "offline",
      ),

    pickupFailed: (missionId, failure) =>
      postEvent(
        missionId,
        {
          event_id: failure.eventId,
          occurred_at: failure.occurredAt,
          client_sent_at: new Date(now()).toISOString(),
          type: "pickupFailed",
          reason_code: failure.reasonCode,
          ...(failure.reasonNote === undefined ? {} : { reason_note: failure.reasonNote }),
          photo_id: failure.photoId,
        },
        "invalidRequest",
        "offline",
      ),

    deliveryFailed: (missionId, failure) =>
      postEvent(
        missionId,
        {
          event_id: failure.eventId,
          occurred_at: failure.occurredAt,
          client_sent_at: new Date(now()).toISOString(),
          type: "deliveryFailed",
          ...(failure.position === undefined ? {} : { position: toPosition(failure.position) }),
          parcels: failure.parcels.map((p) => ({
            parcel_id: p.parcelId,
            reason_code: p.reasonCode,
            ...(p.reasonNote === undefined ? {} : { reason_note: p.reasonNote }),
            photo_id: p.photoId,
            offline_failed_attempts: p.offlineFailedAttempts,
          })),
        },
        "invalidRequest",
        "offline",
      ),

    async submitProof(missionId, parcelId, request): Promise<ProofOutcome> {
      const lost = (reason: ProofRefusal): ProofOutcome =>
        reason === "codeInvalid"
          ? { ok: false, reason, attemptsLeft: null, serverNow: serverNow() }
          : { ok: false, reason, serverNow: serverNow() };
      const { proof } = request;
      const wireProof: ProofBody["proof"] =
        proof.kind === "code"
          ? {
              kind: "code",
              code: proof.code,
              checked_offline: proof.checkedOffline,
              offline_failed_attempts: proof.offlineFailedAttempts,
            }
          : proof.kind === "photo"
            ? { kind: "photo", photo_id: proof.photoId }
            : {
                kind: "signatureAndPhoto",
                signature_photo_id: proof.signaturePhotoId,
                photo_id: proof.photoId,
              };
      try {
        const { data, response, error } = await client.POST("/v1/parcels/{id}/proofs", {
          params: { path: { id: parcelId } },
          body: {
            event_id: request.eventId,
            occurred_at: request.occurredAt,
            client_sent_at: request.clientSentAt,
            ...(request.position === undefined ? {} : { position: toPosition(request.position) }),
            proof: wireProof,
          },
        });
        if (response.status === 200 && isProofResult(data, parcelId))
          return {
            ok: true,
            status: data.proof_status,
            reason: data.reason,
            missionStatus: data.mission_status,
            serverNow: serverNow(),
          };
        const field = fieldOf(error);
        switch (response.status) {
          case 400:
            if (field?.name === "position" && field.reason === "required")
              return lost("positionRequired");
            if (field?.name === "proof.photo_id" || field?.name === "proof.signature_photo_id")
              return lost("photoUsed");
            if (field?.name === "occurred_at" || field?.name === "client_sent_at")
              return lost("invalidTime");
            // Any other 400 writes nothing and a retry gets the same answer: final.
            return lost("invalidRequest");
          // 401 is a lost session (AUTH_REQUIRED), not a gone parcel: `unavailable` keeps the screen as it is.
          case 404:
            return lost("notFound");
          case 409:
            if (field?.name === "event_id" && field.reason === "eventReused")
              return lost("eventReused");
            return lost(field?.reason === "illegalMove" ? "illegalMove" : "unavailable");
          case 422:
            if (field?.reason === "codeInvalid") {
              const left = field.details?.attempts_left;
              return {
                ok: false,
                reason: "codeInvalid",
                attemptsLeft: typeof left === "number" ? left : null,
                serverNow: serverNow(),
              };
            }
            if (field?.reason === "agentRequired") return lost("agentRequired");
            if (field?.name === "proof.kind" && field.reason === "proofKindNotAllowed")
              return lost("proofKindNotAllowed");
            return lost("unavailable");
          default:
            return lost("unavailable");
        }
      } catch (caught) {
        // Only a request that got no answer is "no network" (R402): a 401 or a 5xx above stays `unavailable`.
        if (caught instanceof NetworkError) return lost("offline");
        throw caught;
      }
    },

    async requestAgentValidation(_missionId, parcelId): Promise<AgentAskResult> {
      const no = (reason: AgentRefusal) => ({ ok: false, reason, serverNow: serverNow() }) as const;
      try {
        const { data, response, error } = await client.POST(
          "/v1/parcels/{id}/validation-requests",
          { params: { path: { id: parcelId } } },
        );
        switch (response.status) {
          case 200:
            return data && typeof data.requested_at === "string"
              ? { ok: true, validation: toAgentValidation(data), serverNow: serverNow() }
              : no("unavailable");
          case 401:
            return no("sessionEnded");
          case 404:
            return no("notFound");
          case 409:
            return no(fieldOf(error)?.reason === "illegalMove" ? "illegalMove" : "unavailable");
          default:
            return no("unavailable");
        }
      } catch (caught) {
        if (caught instanceof NetworkError) return no("offline");
        throw caught;
      }
    },

    async uploadPhoto(missionId, file, idempotencyKey): Promise<PhotoResult> {
      try {
        const { data, response, error } = await uploadClient.POST("/v1/missions/{id}/photos", {
          params: { path: { id: missionId }, header: { "Idempotency-Key": idempotencyKey } },
          // The contract types the file as a string (binary); the form carries the real Blob.
          body: { file: "" },
          bodySerializer: () => {
            const form = new FormData();
            form.append("file", file, file.type === "image/png" ? "photo.png" : "photo.jpg");
            return form;
          },
        });
        const field = fieldOf(error);
        switch (response.status) {
          case 201:
            return data && "photo_id" in data && typeof data.photo_id === "string"
              ? { ok: true, photoId: data.photo_id }
              : { ok: false, reason: "unavailable" };
          case 200:
            return data && "stored" in data && data.stored === false
              ? { ok: false, reason: "missionEnded" }
              : { ok: false, reason: "unavailable" };
          case 400:
            return {
              ok: false,
              reason: field?.name === "file" ? "invalidPhoto" : "unavailable",
            };
          case 404:
            return { ok: false, reason: "notFound" };
          // LIV-10: final for this file and this key: a queued upload that gets one would otherwise block the queue for ever.
          case 413:
          case 415:
            return { ok: false, reason: "invalidPhoto" };
          case 409:
            if (asErrorBody(error)?.error.code === "KEY_REUSED")
              return { ok: false, reason: "invalidPhoto" };
            return {
              ok: false,
              reason:
                field?.name === "status" && field.reason === "illegalMove"
                  ? "illegalMove"
                  : "unavailable",
            };
          case 422:
            return {
              ok: false,
              reason:
                field?.name === "file" && field.reason === "infected"
                  ? "photoRefused"
                  : "unavailable",
            };
          default:
            // 401 is a lost session, 503 an unavailable scan or store: send again.
            return { ok: false, reason: "unavailable" };
        }
      } catch (caught) {
        if (caught instanceof NetworkError)
          return { ok: false, reason: "unavailable", offline: true };
        throw caught;
      }
    },

    // The server expires an offer by itself (R303): nothing to do, and nothing is expired here.
    async expireDue() {
      return [];
    },
  };
}
