import type { components, paths } from "@fastgo/contract";
import { now } from "../../clock";
import { serverClock } from "../../server-clock";
import type {
  DriverAuthPort,
  DutyPort,
  Mission,
  MissionPort,
  MissionRead,
  MissionRefusal,
  MissionResult,
  MissionStop,
  PhotoResult,
  RefuseResult,
} from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

type ContractMission = components["schemas"]["Mission"];
type ContractStop = components["schemas"]["MissionStop"];

export type ApiMissionsOptions = ApiClientOptions & {
  /** The server's time as ISO UTC, for the answers that carry none in their body. Default: the shared server clock (fed by `Date`). */
  serverNow?: () => string;
  /** The photo upload waits for the server's ClamAV scan: longer than the 10 s default. */
  uploadTimeoutMs?: number;
};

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
    items: (m.parcels.items ?? []).map((i) => ({ parcelId: i.parcel_id, barcode: i.barcode })),
    cashMillimes: m.cash_to_collect_millimes,
    proofLevel: m.proof_level,
    offeredAt: m.offered_at,
    expiresAt: m.expires_at,
  };
}

const isMission = (value: unknown): value is ContractMission =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ContractMission).id === "string" &&
  typeof (value as ContractMission).status === "string" &&
  typeof (value as ContractMission).pickup === "object" &&
  typeof (value as ContractMission).delivery === "object" &&
  typeof (value as ContractMission).parcels === "object";

type Field = { name: string; reason: string } | undefined;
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
 * (the phone knows nothing more). A lost answer is `unavailable` too: accept and refuse replay by state, the event by its id, so a retry is safe.
 */
export function createApiMissions(
  auth: Pick<DriverAuthPort, "currentSession">,
  duty: Pick<DutyPort, "get">,
  options: ApiMissionsOptions = {},
): MissionPort {
  const client = createApiClient(options);
  // The server answers a photo only after the ClamAV scan: a longer timeout than the other routes, or a slow network gives `unavailable` and 409 `busy` on the replay.
  const uploadClient = createApiClient({
    ...options,
    timeoutMs: options.uploadTimeoutMs ?? 60_000,
  });
  const serverNow = options.serverNow ?? (() => new Date(serverClock.nowMs()).toISOString());
  const signedIn = () => auth.currentSession()?.driverId ?? null;

  const refusedAnswer = (reason: MissionRefusal) =>
    ({ ok: false, reason, serverNow: serverNow() }) as const;

  /** Lost answers are `unavailable`; every other thrown error is a bug and goes up. */
  async function guarded<T extends MissionResult | RefuseResult>(run: () => Promise<T>) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof NetworkError) return refusedAnswer("unavailable");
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

  /** The `POST /v1/missions/{id}/events` answers, shared by every event type. A lost answer is `unavailable`: the same event id is sent again. */
  const postEvent = (
    missionId: string,
    body: EventBody,
    otherBadRequest: MissionRefusal = "unavailable",
  ) =>
    guarded(async () => {
      const { data, response, error } = await client.POST("/v1/missions/{id}/events", {
        params: { path: { id: missionId } },
        body,
      });
      if (response.status === 200 && isMission(data))
        return { ok: true, mission: toMission(data), serverNow: serverNow() };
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
          if (field?.name === "reason_note" && field.reason === "required")
            return refusedAnswer("reasonNoteRequired");
          if (field?.name === "photo_id") return refusedAnswer("photoUsed");
          // Any other 400 writes nothing and a retry gets the same answer: final, not `unavailable`.
          return refusedAnswer(otherBadRequest);
        case 409:
          if (field?.name === "event_id" && field.reason === "eventReused")
            return refusedAnswer("eventReused");
          if (
            field?.reason === "illegalMove" &&
            /^(status|parcels\[\d+\]\.status)$/.test(field.name)
          )
            return refusedAnswer("illegalMove");
          return refusedAnswer("unavailable");
        default:
          return refusedAnswer("unavailable");
      }
    });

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
      postEvent(missionId, {
        event_id: event.eventId,
        occurred_at: event.occurredAt,
        type: "arrived",
      }),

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
      ),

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
          case 409:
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
        if (caught instanceof NetworkError) return { ok: false, reason: "unavailable" };
        throw caught;
      }
    },

    // The server expires an offer by itself (R303): nothing to do, and nothing is expired here.
    async expireDue() {
      return [];
    },
  };
}
