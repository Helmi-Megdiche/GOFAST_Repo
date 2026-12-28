import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiMissions, toMission, UPLOAD_TIMEOUT_MS } from "./missions";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const MISSION = "33333333-3333-4333-8333-333333333333";
const EVENT = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-12-15T10:00:00.000Z";
const OFFERED = "2026-12-15T09:59:00.000Z";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const errorBody = (
  code: string,
  fields: { name: string; reason: string; details?: Record<string, number> }[] = [],
) => ({
  error: { code, message: "x", fields, trace_id: "t1" },
});
const stop = (name: string | null, window: { start_at: string; end_at: string } | null = null) => ({
  name,
  street: "Avenue Test",
  zone_id: "55555555-5555-4555-8555-555555555555",
  zone_name: "Tunis Ville",
  note: null,
  latitude: 36.8,
  longitude: 10.18,
  window,
});
/** A recorded `Mission` of the contract. */
const wire = (overrides: Record<string, unknown> = {}) => ({
  id: MISSION,
  order_id: "66666666-6666-4666-8666-666666666666",
  tracking_number: "FG-7K4M-2QXP",
  kind: "pickup",
  status: "proposed",
  offered_at: OFFERED,
  expires_at: "2026-12-15T10:02:00.000Z",
  arrived_at: null,
  finished_at: null,
  service: "express",
  pickup: stop("Boutique Test", {
    start_at: "2026-12-15T09:00:00.000Z",
    end_at: "2026-12-15T12:00:00.000Z",
  }),
  delivery: stop(null),
  parcels: {
    count: 2,
    size: "small",
    weight_grams: 2000,
    items: [
      {
        parcel_id: "77777777-7777-4777-8777-777777777771",
        barcode: "FG-7K4M-2QXP-1",
        offline_check: null,
        agent_validation: null,
      },
      {
        parcel_id: "77777777-7777-4777-8777-777777777772",
        barcode: "FG-7K4M-2QXP-2",
        offline_check: null,
        agent_validation: null,
      },
    ],
  },
  cash_to_collect_millimes: 48_500,
  proof_level: "codeOrAgentPhoneWithSignatureAndPhoto",
  can_call: true,
  ...overrides,
});
const page = (items: unknown[], next_cursor: string | null = null) => ({
  items,
  next_cursor,
  server_time: NOW,
});

function setup(
  handler: (request: Request) => Promise<Response>,
  options: { onDuty?: boolean; signedIn?: boolean } = {},
) {
  const fetchImpl = vi.fn(handler);
  const onUnauthorized = vi.fn();
  const dutyGet = vi.fn(async () => ({ onDuty: options.onDuty ?? true, since: null }));
  const port = createApiMissions(
    {
      currentSession: () =>
        options.signedIn === false
          ? null
          : { driverId: DRIVER, firstName: "Sami", deviceId: "d", managerPhone: null },
    },
    { get: dutyGet },
    {
      fetch: fetchImpl,
      baseUrl: "http://d.test",
      locale: () => "fr",
      onServerTime: () => {},
      onUnauthorized,
      serverNow: () => NOW,
    },
  );
  return { port, fetchImpl, onUnauthorized, dutyGet };
}
const bodyOf = async (request: Request) => JSON.parse(await request.clone().text()) as unknown;
const conflict = (name: string, reason: string) => errorBody("STATE_CONFLICT", [{ name, reason }]);

beforeEach(() => vi.clearAllMocks());

describe("LIV-03 LIV-04 mission mapping (contract Mission to the screens' Mission)", () => {
  it("SUI-03 LIV-04 maps the position the recipient shared and the corrected landmark on the delivery stop", () => {
    const base = wire() as { delivery: object };
    const m = toMission({
      ...base,
      status: "accepted",
      delivery: {
        ...base.delivery,
        note: "Porte verte, 1er étage",
        recipient_position: {
          lat: 36.81,
          lng: 10.19,
          accuracy_m: 12,
          shared_at: "2026-12-15T10:20:00.000Z",
        },
      },
    } as never);
    expect(m.delivery.note).toBe("Porte verte, 1er étage");
    expect(m.delivery.recipientPosition).toEqual({
      latitude: 36.81,
      longitude: 10.19,
      accuracyM: 12,
      sharedAt: "2026-12-15T10:20:00.000Z",
    });
    // An API before SUI-03 omits the field (optional in the contract): no position.
    expect(m.pickup.recipientPosition).toBeNull();
  });

  it("LIV-04 maps every field, the stop window to its end, the weight to grams", () => {
    expect(toMission(wire() as never)).toEqual({
      id: MISSION,
      kind: "pickup",
      status: "proposed",
      trackingCode: "FG-7K4M-2QXP",
      offer: "express",
      pickup: {
        name: "Boutique Test",
        street: "Avenue Test",
        delegation: "Tunis Ville",
        note: null,
        latitude: 36.8,
        longitude: 10.18,
        window: "2026-12-15T12:00:00.000Z",
        recipientPosition: null,
      },
      delivery: {
        name: null,
        street: "Avenue Test",
        delegation: "Tunis Ville",
        note: null,
        latitude: 36.8,
        longitude: 10.18,
        window: null,
        recipientPosition: null,
      },
      parcels: { count: 2, size: "small", weightGrams: 2000 },
      items: [
        {
          parcelId: "77777777-7777-4777-8777-777777777771",
          barcode: "FG-7K4M-2QXP-1",
          offlineCheck: null,
          agentValidation: null,
          outcome: null,
        },
        {
          parcelId: "77777777-7777-4777-8777-777777777772",
          barcode: "FG-7K4M-2QXP-2",
          offlineCheck: null,
          agentValidation: null,
          outcome: null,
        },
      ],
      cashMillimes: 48_500,
      proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
      canCall: true,
      offeredAt: OFFERED,
      expiresAt: "2026-12-15T10:02:00.000Z",
    });
  });

  it("BO-15 A07 the round of a mission is mapped, and absent without one", () => {
    const start_at = "2026-12-09T13:00:00.000Z";
    const round = { round_id: "r1", name: "Lac", start_at, position: 3, stop_count: 8 };
    expect(toMission(wire({ round }) as never).round).toEqual({
      roundId: "r1",
      name: "Lac",
      startAt: start_at,
      position: 3,
      stopCount: 8,
    });
    expect(toMission(wire({}) as never).round).toBeUndefined();
  });

  it("LIV-03 R303 expires_at null stays null: no delay set, no countdown, nothing invented", () => {
    expect(toMission(wire({ expires_at: null }) as never).expiresAt).toBeNull();
  });
});

describe("LIV-04 GET /v1/missions", () => {
  it("LIV-04 list: asks the three live states, repeated, and takes the server time of the body", async () => {
    const { port, fetchImpl } = setup(async () => json(200, page([wire()])));
    const read = await port.list(DRIVER);
    expect(read.serverNow).toBe(NOW);
    expect(read.missions.map((m) => m.id)).toEqual([MISSION]);
    const url = new URL(fetchImpl.mock.calls[0]![0].url);
    expect(url.pathname).toBe("/v1/missions");
    expect(url.searchParams.getAll("status")).toEqual(["proposed", "accepted", "arrived"]);
  });

  it("LIV-04 list: follows next_cursor until the last page", async () => {
    const second = wire({ id: "77777777-7777-4777-8777-777777777777" });
    const { port, fetchImpl } = setup(async (request) =>
      new URL(request.url).searchParams.get("cursor") === "c2"
        ? json(200, page([second]))
        : json(200, page([wire()], "c2")),
    );
    const read = await port.list(DRIVER);
    expect(read.missions).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("LIV-04 RV-28: a failed read throws, it is never an empty list (401, 500, lost answer)", async () => {
    for (const status of [401, 403, 500]) {
      const { port } = setup(async () => json(status, errorBody("X")));
      await expect(port.list(DRIVER)).rejects.toThrow();
    }
    const lost = setup(async () => Promise.reject(new TypeError("cut")));
    await expect(lost.port.list(DRIVER)).rejects.toThrow();
  });

  it("LIV-04 401 tells onUnauthorized", async () => {
    const { port, onUnauthorized } = setup(async () => json(401, errorBody("AUTH_REQUIRED")));
    await expect(port.list(DRIVER)).rejects.toThrow();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("LIV-03 offers: only the proposed state is asked, while on duty", async () => {
    const { port, fetchImpl } = setup(async () => json(200, page([wire()])));
    expect((await port.offers(DRIVER)).missions).toHaveLength(1);
    expect(new URL(fetchImpl.mock.calls[0]![0].url).searchParams.getAll("status")).toEqual([
      "proposed",
    ]);
  });

  it("LIV-02 LIV-03 offers: off duty shows none and asks the list nothing", async () => {
    const { port, fetchImpl } = setup(async () => json(200, page([wire()])), { onDuty: false });
    expect(await port.offers(DRIVER)).toEqual({ missions: [], serverNow: NOW });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("RV-19 not the signed-in driver: nothing is sent", async () => {
    const { port, fetchImpl } = setup(async () => json(200, page([])));
    await expect(port.list("someone-else")).rejects.toThrow();
    await expect(port.offers("someone-else")).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("LIV-03 POST /v1/missions/{id}/accept", () => {
  it("LIV-03 200: the accepted mission, no body sent", async () => {
    const { port, fetchImpl } = setup(async () => json(200, wire({ status: "accepted" })));
    const result = await port.accept(MISSION);
    expect(result).toMatchObject({ ok: true, serverNow: NOW });
    expect(result.ok && result.mission.status).toBe("accepted");
    const request = fetchImpl.mock.calls[0]![0];
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe(`/v1/missions/${MISSION}/accept`);
    expect(await request.clone().text()).toBe("");
  });

  it.each([
    ["404 NOT_FOUND", 404, errorBody("NOT_FOUND"), "notFound"],
    ["401 AUTH_REQUIRED", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
    ["409 status/expired", 409, conflict("status", "expired"), "expired"],
    ["409 status/notOffered", 409, conflict("status", "notOffered"), "notOffered"],
    ["409 request/busy asks again", 409, conflict("request", "busy"), "unavailable"],
    ["409 unknown reason", 409, conflict("status", "other"), "unavailable"],
    [
      "422 offDuty",
      422,
      errorBody("RULE_REFUSED", [{ name: "on_duty", reason: "offDuty" }]),
      "offDuty",
    ],
    [
      "422 offDuty reason under another code",
      422,
      errorBody("VALIDATION_FAILED", [{ name: "on_duty", reason: "offDuty" }]),
      "unavailable",
    ],
    [
      "422 unknown reason",
      422,
      errorBody("RULE_REFUSED", [{ name: "x", reason: "other" }]),
      "unavailable",
    ],
    ["400", 400, errorBody("VALIDATION_FAILED"), "unavailable"],
    ["403", 403, errorBody("ACCESS_DENIED"), "unavailable"],
    ["500", 500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("LIV-03 R303 accept %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await port.accept(MISSION)).toEqual({ ok: false, reason, serverNow: NOW });
  });

  it("LIV-03 a lost answer is unavailable: accept replays by state, so a retry is safe", async () => {
    const { port } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await port.accept(MISSION)).toEqual({
      ok: false,
      reason: "unavailable",
      serverNow: NOW,
    });
  });

  it("LIV-03 a 200 with an unreadable body is unavailable", async () => {
    const { port } = setup(async () => json(200, { id: 3 }));
    expect(await port.accept(MISSION)).toMatchObject({ ok: false, reason: "unavailable" });
  });
});

describe("LIV-03 POST /v1/missions/{id}/refuse", () => {
  it("LIV-03 200: the reason is sent, the answer is id and status only", async () => {
    const { port, fetchImpl } = setup(async () => json(200, { id: MISSION, status: "refused" }));
    expect(await port.refuse(MISSION, "Trop loin")).toEqual({
      ok: true,
      refused: { id: MISSION, status: "refused" },
      serverNow: NOW,
    });
    const request = fetchImpl.mock.calls[0]![0];
    expect(new URL(request.url).pathname).toBe(`/v1/missions/${MISSION}/refuse`);
    expect(await bodyOf(request)).toEqual({ reason: "Trop loin" });
  });

  it.each([
    ["404", 404, errorBody("NOT_FOUND"), "notFound"],
    ["401", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
    [
      "400 on reason",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "reason", reason: "tooLong" }]),
      "invalidReason",
    ],
    [
      "400 on another field",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "x", reason: "y" }]),
      "unavailable",
    ],
    ["409 status/expired", 409, conflict("status", "expired"), "expired"],
    ["409 status/notOffered", 409, conflict("status", "notOffered"), "notOffered"],
    ["409 request/busy", 409, conflict("request", "busy"), "unavailable"],
    ["403", 403, errorBody("ACCESS_DENIED"), "unavailable"],
    ["500", 500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("LIV-03 R303 refuse %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await port.refuse(MISSION, "x")).toEqual({ ok: false, reason, serverNow: NOW });
  });

  it("LIV-03 a lost answer is unavailable", async () => {
    const { port } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await port.refuse(MISSION, "x")).toMatchObject({ ok: false, reason: "unavailable" });
  });
});

describe("LIV-06 POST /v1/missions/{id}/events (arrived)", () => {
  const event = { eventId: EVENT, occurredAt: "2026-12-15T09:59:30.000Z" };

  it("LIV-06 200: sends the envelope with type arrived and returns the mission", async () => {
    const { port, fetchImpl } = setup(async () => json(200, wire({ status: "arrived" })));
    const result = await port.arrived(MISSION, event);
    expect(result.ok && result.mission.status).toBe("arrived");
    const request = fetchImpl.mock.calls[0]![0];
    expect(new URL(request.url).pathname).toBe(`/v1/missions/${MISSION}/events`);
    expect(await bodyOf(request)).toEqual({
      event_id: EVENT,
      occurred_at: event.occurredAt,
      type: "arrived",
    });
  });

  it.each([
    ["404", 404, errorBody("NOT_FOUND"), "notFound"],
    ["401", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
    [
      "400 on occurred_at",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "occurred_at", reason: "ahead" }]),
      "invalidTime",
    ],
    [
      "400 on another field",
      400,
      // LIV-10: kept, not final: a refusal would take the proofs behind it.
      errorBody("VALIDATION_FAILED", [{ name: "type", reason: "x" }]),
      "unavailable",
    ],
    ["409 event_id/eventReused", 409, conflict("event_id", "eventReused"), "eventReused"],
    ["409 status/illegalMove", 409, conflict("status", "illegalMove"), "illegalMove"],
    ["409 request/busy", 409, conflict("request", "busy"), "unavailable"],
    ["500", 500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("LIV-06 arrived %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await port.arrived(MISSION, event)).toEqual({ ok: false, reason, serverNow: NOW });
  });

  it("LIV-06 LIV-10 a lost answer is offline: the same event id is sent again, the server replays by event", async () => {
    const { port } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await port.arrived(MISSION, event)).toMatchObject({ ok: false, reason: "offline" });
  });
});

describe("R303 offer timeout is the server's", () => {
  it("R303 expireDue does nothing and sends nothing", async () => {
    const { port, fetchImpl } = setup(async () => json(200, page([])));
    expect(await port.expireDue(Date.now())).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("LIV-05 R502 T21 POST /v1/missions/{id}/events (pickedUp, pickupFailed)", () => {
  const event = { eventId: EVENT, occurredAt: "2026-12-15T09:59:30.000Z" };
  const PHOTO = "88888888-8888-4888-8888-888888888888";

  it("LIV-05 the contract's items become the mission's parcels (empty when omitted)", () => {
    expect(toMission(wire({ status: "accepted" }) as never).items).toEqual([
      {
        parcelId: "77777777-7777-4777-8777-777777777771",
        barcode: "FG-7K4M-2QXP-1",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
      {
        parcelId: "77777777-7777-4777-8777-777777777772",
        barcode: "FG-7K4M-2QXP-2",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
    ]);
    const bare = wire({ parcels: { count: 2, size: "small", weight_grams: 1 } });
    expect(toMission(bare as never).items).toEqual([]);
  });

  it("LIV-05 T21 pickedUp sends the barcodes with the event id and returns the finished mission", async () => {
    const { port, fetchImpl } = setup(async () => json(200, wire({ status: "finished" })));
    const result = await port.pickedUp(MISSION, { ...event, barcodes: ["FG-7K4M-2QXP-1"] });
    expect(result.ok && result.mission.status).toBe("finished");
    const request = fetchImpl.mock.calls[0]![0];
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe(`/v1/missions/${MISSION}/events`);
    const body = (await bodyOf(request)) as Record<string, unknown>;
    expect(body).toMatchObject({
      event_id: EVENT,
      occurred_at: event.occurredAt,
      type: "pickedUp",
      parcels: ["FG-7K4M-2QXP-1"],
    });
    expect(typeof body.client_sent_at).toBe("string");
    expect(body).not.toHaveProperty("position");
  });

  it.each([
    [false, false],
    [true, undefined],
    [undefined, undefined],
  ])("R304 D8 pickedUp with delivery_offered %s", async (sent, expected) => {
    const { port } = setup(async () =>
      json(200, wire({ status: "finished", delivery_offered: sent })),
    );
    const result = await port.pickedUp(MISSION, { ...event, barcodes: ["FG-7K4M-2QXP-1"] });
    expect(result.ok && result.deliveryOffered).toBe(expected);
  });

  it("R502 pickupFailed sends reason, note and photo", async () => {
    const { port, fetchImpl } = setup(async () => json(200, wire({ status: "finished" })));
    await port.pickupFailed(MISSION, {
      ...event,
      reasonCode: "other",
      reasonNote: "Portail fermé",
      photoId: PHOTO,
    });
    expect(await bodyOf(fetchImpl.mock.calls[0]![0])).toMatchObject({
      type: "pickupFailed",
      reason_code: "other",
      reason_note: "Portail fermé",
      photo_id: PHOTO,
    });
  });

  it.each([
    [
      "400 parcels/unknownBarcode",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "parcels", reason: "unknownBarcode" }]),
      "unknownBarcode",
    ],
    [
      "400 reason_note/required",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "reason_note", reason: "required" }]),
      "reasonNoteRequired",
    ],
    [
      "400 photo_id/unknownPhoto",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "photo_id", reason: "unknownPhoto" }]),
      "photoUsed",
    ],
    [
      "400 photo_id/photoUsed",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "photo_id", reason: "photoUsed" }]),
      "photoUsed",
    ],
    [
      "400 occurred_at",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "occurred_at", reason: "ahead" }]),
      "invalidTime",
    ],
    ["409 eventReused", 409, conflict("event_id", "eventReused"), "eventReused"],
    ["409 status/illegalMove", 409, conflict("status", "illegalMove"), "illegalMove"],
    [
      "409 parcels[0].status/illegalMove",
      409,
      conflict("parcels[0].status", "illegalMove"),
      "illegalMove",
    ],
    ["404", 404, errorBody("NOT_FOUND"), "notFound"],
    ["401", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
    ["500", 500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("LIV-05 R502 %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    const expected = { ok: false, reason, serverNow: NOW };
    expect(await port.pickedUp(MISSION, { ...event, barcodes: ["a"] })).toEqual(expected);
    expect(
      await port.pickupFailed(MISSION, { ...event, reasonCode: "recipientAbsent", photoId: PHOTO }),
    ).toEqual(expected);
  });

  it("LIV-05 LIV-10 a lost answer is offline (the same event id is sent again)", async () => {
    const { port } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await port.pickedUp(MISSION, { ...event, barcodes: ["a"] })).toMatchObject({
      ok: false,
      reason: "offline",
    });
    expect(
      await port.pickupFailed(MISSION, { ...event, reasonCode: "recipientAbsent", photoId: PHOTO }),
    ).toMatchObject({ ok: false, reason: "offline" });
  });
});

describe("R502 POST /v1/missions/{id}/photos", () => {
  const file = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
  const KEY = "99999999-9999-4999-8999-999999999999";

  it("R502 201 sends a multipart file with the Idempotency-Key and returns the photo id", async () => {
    const { port, fetchImpl } = setup(async () =>
      json(201, { photo_id: "88888888-8888-4888-8888-888888888888" }),
    );
    expect(await port.uploadPhoto(MISSION, file, KEY)).toEqual({
      ok: true,
      photoId: "88888888-8888-4888-8888-888888888888",
    });
    const request = fetchImpl.mock.calls[0]![0];
    expect(new URL(request.url).pathname).toBe(`/v1/missions/${MISSION}/photos`);
    expect(request.headers.get("Idempotency-Key")).toBe(KEY);
    expect(request.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const form = await request.clone().formData();
    expect((form.get("file") as File).size).toBe(3);
  });

  it("R502 the upload has its own, longer timeout (the server waits for the virus scan)", async () => {
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return json(201, { photo_id: "88888888-8888-4888-8888-888888888888" });
    };
    const make = (uploadTimeoutMs?: number) =>
      createApiMissions(
        {
          currentSession: () => ({
            driverId: DRIVER,
            firstName: "Sami",
            deviceId: "d",
            managerPhone: null,
          }),
        },
        { get: async () => ({ onDuty: true, since: null }) },
        {
          fetch: slow,
          baseUrl: "http://d.test",
          locale: () => "fr",
          onServerTime: () => {},
          serverNow: () => NOW,
          timeoutMs: 20,
          ...(uploadTimeoutMs === undefined ? {} : { uploadTimeoutMs }),
        },
      );
    expect(await make(500).uploadPhoto(MISSION, file, KEY)).toMatchObject({ ok: true });
    expect(await make(20).uploadPhoto(MISSION, file, KEY)).toEqual({
      ok: false,
      reason: "unavailable",
      offline: true,
    });
  });

  it.each([
    ["200 not stored", 200, { stored: false, reason: "missionEnded" }, "missionEnded"],
    [
      "400 file/invalidType",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "file", reason: "invalidType" }]),
      "invalidPhoto",
    ],
    [
      "400 file/tooLarge",
      400,
      errorBody("VALIDATION_FAILED", [{ name: "file", reason: "tooLarge" }]),
      "invalidPhoto",
    ],
    [
      "422 file/infected",
      422,
      errorBody("RULE_REFUSED", [{ name: "file", reason: "infected" }]),
      "photoRefused",
    ],
    ["503", 503, errorBody("PROVIDER_UNAVAILABLE"), "unavailable"],
    ["404", 404, errorBody("NOT_FOUND"), "notFound"],
    ["409 status/illegalMove", 409, conflict("status", "illegalMove"), "illegalMove"],
    ["409 request/busy", 409, conflict("request", "busy"), "unavailable"],
    ["409 KEY_REUSED", 409, errorBody("KEY_REUSED"), "invalidPhoto"],
    ["413", 413, errorBody("VALIDATION_FAILED"), "invalidPhoto"],
    ["415", 415, errorBody("VALIDATION_FAILED"), "invalidPhoto"],
    ["408", 408, errorBody("PROVIDER_UNAVAILABLE"), "unavailable"],
    ["429", 429, errorBody("RATE_LIMITED"), "unavailable"],
    ["401", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
  ])("R502 photo %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await port.uploadPhoto(MISSION, file, KEY)).toEqual({ ok: false, reason });
  });

  it("R502 a lost answer is unavailable", async () => {
    const { port } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await port.uploadPhoto(MISSION, file, KEY)).toEqual({
      ok: false,
      reason: "unavailable",
      offline: true,
    });
  });
});

describe("LIV-05 R502 T21 an unmapped 400 is final (invalidRequest)", () => {
  const event = { eventId: EVENT, occurredAt: "2026-12-15T09:59:30.000Z" };
  const PHOTO = "88888888-8888-4888-8888-888888888888";
  const invalid = errorBody("VALIDATION_FAILED", [{ name: "reason_note", reason: "tooLong" }]);

  it("R502 LIV-10 pickupFailed: a 400 on another field is invalidRequest, a 500 stays unavailable, a lost answer is offline", async () => {
    const call = (port: ReturnType<typeof setup>["port"]) =>
      port.pickupFailed(MISSION, {
        ...event,
        reasonCode: "other",
        reasonNote: "x",
        photoId: PHOTO,
      });
    expect(await call(setup(async () => json(400, invalid)).port)).toMatchObject({
      ok: false,
      reason: "invalidRequest",
    });
    expect(
      await call(setup(async () => json(500, errorBody("INTERNAL_ERROR"))).port),
    ).toMatchObject({ reason: "unavailable" });
    expect(await call(setup(async () => Promise.reject(new TypeError("cut"))).port)).toMatchObject({
      reason: "offline",
    });
  });

  it("T21 pickedUp: a 400 on another field is invalidRequest, a 500 stays unavailable", async () => {
    const call = (port: ReturnType<typeof setup>["port"]) =>
      port.pickedUp(MISSION, { ...event, barcodes: ["FG-7K4M-2QXP-1"] });
    expect(await call(setup(async () => json(400, invalid)).port)).toMatchObject({
      ok: false,
      reason: "invalidRequest",
    });
    expect(
      await call(setup(async () => json(500, errorBody("INTERNAL_ERROR"))).port),
    ).toMatchObject({ reason: "unavailable" });
    // 401 is a lost session, not a final answer: send it again after signing in
    expect(await call(setup(async () => json(401, errorBody("AUTH_REQUIRED"))).port)).toMatchObject(
      { reason: "unavailable" },
    );
  });
});

const PARCEL = "0c8d6f2a-9b3e-4d71-8f5a-1e2b3c4d5e6f";
const PHOTO_A = "88888888-8888-4888-8888-888888888881";
const PHOTO_B = "88888888-8888-4888-8888-888888888882";
const verr = (name: string, reason: string, details?: Record<string, number>) =>
  errorBody("VALIDATION_FAILED", [{ name, reason, ...(details ? { details } : {}) }]);

describe("R402 MissionParcel.offline_check to the screens", () => {
  it("R402 maps every field of the check, snake_case to camelCase, and null stays null", () => {
    const check = {
      alg: "pbkdf2-sha256-t8",
      salt: "AAECAwQFBgcICQoLDA0ODw",
      iterations: 100_000,
      fingerprint: "b6",
      max_attempts: 2,
      valid_until: "2026-12-15T21:00:00Z",
    };
    const m = wire({
      kind: "delivery",
      status: "accepted",
      parcels: {
        count: 2,
        size: "small",
        weight_grams: 1,
        items: [
          { parcel_id: PARCEL, barcode: "B1", offline_check: check, agent_validation: null },
          {
            parcel_id: "77777777-7777-4777-8777-777777777772",
            barcode: "B2",
            offline_check: null,
            agent_validation: null,
          },
        ],
      },
    });
    expect(toMission(m as never).items).toEqual([
      {
        parcelId: PARCEL,
        barcode: "B1",
        offlineCheck: {
          alg: "pbkdf2-sha256-t8",
          salt: "AAECAwQFBgcICQoLDA0ODw",
          iterations: 100_000,
          fingerprint: "b6",
          maxAttempts: 2,
          validUntil: "2026-12-15T21:00:00Z",
        },
        agentValidation: null,
        outcome: null,
      },
      {
        parcelId: "77777777-7777-4777-8777-777777777772",
        barcode: "B2",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
    ]);
  });
});

describe("LIV-06 LIV-07 R401 T15 T16 POST /v1/parcels/{id}/proofs", () => {
  const request = {
    eventId: EVENT,
    occurredAt: "2026-12-15T09:59:30.000Z",
    clientSentAt: "2026-12-15T10:00:00.000Z",
  };
  const code = {
    kind: "code",
    code: "4821",
    checkedOffline: true,
    offlineFailedAttempts: 1,
  } as const;
  const send = (port: ReturnType<typeof setup>["port"], over = {}) =>
    port.submitProof(MISSION, PARCEL, { ...request, proof: code, ...over });
  const ok = (over = {}) => ({
    parcel_id: PARCEL,
    proof_status: "verified",
    reason: null,
    mission_status: "finished",
    ...over,
  });

  it("T16 sends the code proof in the contract's shape to the parcel's route and returns the outcome", async () => {
    const { port, fetchImpl } = setup(async () => json(200, ok()));
    expect(await send(port)).toEqual({
      ok: true,
      status: "verified",
      reason: null,
      missionStatus: "finished",
      serverNow: NOW,
    });
    const r = fetchImpl.mock.calls[0]![0];
    expect(r.method).toBe("POST");
    expect(new URL(r.url).pathname).toBe(`/v1/parcels/${PARCEL}/proofs`);
    expect(await bodyOf(r)).toEqual({
      event_id: EVENT,
      occurred_at: request.occurredAt,
      client_sent_at: request.clientSentAt,
      proof: { kind: "code", code: "4821", checked_offline: true, offline_failed_attempts: 1 },
    });
  });

  it("LIV-07 sends photo and signatureAndPhoto proofs with the position as accuracy_m", async () => {
    const { port, fetchImpl } = setup(async () => json(200, ok()));
    const position = { lat: 36.8, lng: 10.18, accuracyM: 12 };
    await send(port, { position, proof: { kind: "photo", photoId: PHOTO_A } });
    await send(port, {
      proof: { kind: "signatureAndPhoto", signaturePhotoId: PHOTO_A, photoId: PHOTO_B },
    });
    expect(await bodyOf(fetchImpl.mock.calls[0]![0])).toMatchObject({
      position: { lat: 36.8, lng: 10.18, accuracy_m: 12 },
      proof: { kind: "photo", photo_id: PHOTO_A },
    });
    const second = (await bodyOf(fetchImpl.mock.calls[1]![0])) as Record<string, unknown>;
    expect(second.position).toBeUndefined();
    expect(second.proof).toEqual({
      kind: "signatureAndPhoto",
      signature_photo_id: PHOTO_A,
      photo_id: PHOTO_B,
    });
  });

  it.each(["codeInvalid", "timeOutOfWindow", "clockUntrusted", "missionEnded", "stateChanged"])(
    "T16 200 rejected %s is an outcome, not a refusal",
    async (reason) => {
      const { port } = setup(async () =>
        json(200, ok({ proof_status: "rejected", reason, mission_status: "arrived" })),
      );
      expect(await send(port)).toMatchObject({
        ok: true,
        status: "rejected",
        reason,
        missionStatus: "arrived",
      });
    },
  );

  it.each([
    ["400 position required", 400, verr("position", "required"), "positionRequired"],
    ["400 proof.photo_id photoUsed", 400, verr("proof.photo_id", "photoUsed"), "photoUsed"],
    ["400 proof.photo_id unknownPhoto", 400, verr("proof.photo_id", "unknownPhoto"), "photoUsed"],
    [
      "400 proof.signature_photo_id",
      400,
      verr("proof.signature_photo_id", "unknownPhoto"),
      "photoUsed",
    ],
    ["400 occurred_at", 400, verr("occurred_at", "ahead"), "invalidTime"],
    ["400 client_sent_at", 400, verr("client_sent_at", "ahead"), "invalidTime"],
    ["400 another field", 400, verr("proof.code", "pattern"), "invalidRequest"],
    ["401", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
    ["404", 404, errorBody("NOT_FOUND"), "notFound"],
    ["409 eventReused", 409, conflict("event_id", "eventReused"), "eventReused"],
    ["409 illegalMove", 409, conflict("status", "illegalMove"), "illegalMove"],
    ["409 busy", 409, conflict("request", "busy"), "unavailable"],
    [
      "422 agentRequired",
      422,
      errorBody("RULE_REFUSED", [{ name: "proof.code", reason: "agentRequired" }]),
      "agentRequired",
    ],
    [
      "422 proofKindNotAllowed",
      422,
      errorBody("RULE_REFUSED", [{ name: "proof.kind", reason: "proofKindNotAllowed" }]),
      "proofKindNotAllowed",
    ],
    [
      "422 another rule",
      422,
      errorBody("RULE_REFUSED", [{ name: "x", reason: "y" }]),
      "unavailable",
    ],
    ["500", 500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("LIV-06 %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await send(port)).toEqual({ ok: false, reason, serverNow: NOW });
  });

  it("T15 422 codeInvalid carries details.attempts_left (null when absent)", async () => {
    const wrong = (details?: Record<string, number>) =>
      json(422, {
        error: {
          code: "RULE_REFUSED",
          message: "x",
          fields: [{ name: "proof.code", reason: "codeInvalid", details }],
          trace_id: "t",
        },
      });
    const online = { kind: "code", code: "0000", checkedOffline: false, offlineFailedAttempts: 0 };
    expect(
      await send(setup(async () => wrong({ attempts_left: 3 })).port, { proof: online }),
    ).toEqual({ ok: false, reason: "codeInvalid", attemptsLeft: 3, serverNow: NOW });
    expect(await send(setup(async () => wrong()).port, { proof: online })).toEqual({
      ok: false,
      reason: "codeInvalid",
      attemptsLeft: null,
      serverNow: NOW,
    });
  });

  it("T16 a lost answer is offline (the phone may run the R402 check); a 200 with an unreadable body is unavailable (the same event id is sent again)", async () => {
    expect(await send(setup(async () => Promise.reject(new TypeError("cut"))).port)).toMatchObject({
      ok: false,
      reason: "offline",
    });
    expect(await send(setup(async () => json(200, { parcel_id: "other" })).port)).toMatchObject({
      reason: "unavailable",
    });
  });

  it("T16 a 401 tells onUnauthorized", async () => {
    const { port, onUnauthorized } = setup(async () => json(401, errorBody("AUTH_REQUIRED")));
    await send(port);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe("T18 R501 R502 POST /v1/missions/{id}/events (deliveryFailed)", () => {
  const failure = {
    eventId: EVENT,
    occurredAt: "2026-12-15T09:59:30.000Z",
    position: { lat: 36.8, lng: 10.18, accuracyM: 8 },
    parcels: [
      {
        parcelId: PARCEL,
        reasonCode: "other" as const,
        reasonNote: "Portail fermé",
        photoId: PHOTO_A,
        offlineFailedAttempts: 2,
      },
      {
        parcelId: "p2",
        reasonCode: "recipientAbsent" as const,
        photoId: PHOTO_B,
        offlineFailedAttempts: 0,
      },
    ],
  };

  it("T18 sends the parcels one by one with their own photo, the note only when given, and returns the mission", async () => {
    const { port, fetchImpl } = setup(async () =>
      json(200, wire({ kind: "delivery", status: "finished" })),
    );
    const result = await port.deliveryFailed(MISSION, failure);
    expect(result.ok && result.mission.status).toBe("finished");
    expect(await bodyOf(fetchImpl.mock.calls[0]![0])).toEqual({
      event_id: EVENT,
      occurred_at: failure.occurredAt,
      client_sent_at: expect.any(String),
      type: "deliveryFailed",
      position: { lat: 36.8, lng: 10.18, accuracy_m: 8 },
      parcels: [
        {
          parcel_id: PARCEL,
          reason_code: "other",
          reason_note: "Portail fermé",
          photo_id: PHOTO_A,
          offline_failed_attempts: 2,
        },
        {
          parcel_id: "p2",
          reason_code: "recipientAbsent",
          photo_id: PHOTO_B,
          offline_failed_attempts: 0,
        },
      ],
    });
  });

  it.each([
    [
      "400 parcels[0].parcel_id unknownParcel",
      400,
      verr("parcels[0].parcel_id", "unknownParcel"),
      "unknownParcel",
    ],
    [
      "400 parcels[1].reason_note required",
      400,
      verr("parcels[1].reason_note", "required"),
      "reasonNoteRequired",
    ],
    [
      "400 parcels[0].photo_id photoUsed",
      400,
      verr("parcels[0].photo_id", "photoUsed"),
      "photoUsed",
    ],
    ["400 photo_id unknownPhoto", 400, verr("photo_id", "unknownPhoto"), "photoUsed"],
    ["400 occurred_at", 400, verr("occurred_at", "ahead"), "invalidTime"],
    ["400 another field", 400, verr("parcels", "tooMany"), "invalidRequest"],
    ["401", 401, errorBody("AUTH_REQUIRED"), "unavailable"],
    ["404", 404, errorBody("NOT_FOUND"), "notFound"],
    ["409 parcels[0].status", 409, conflict("parcels[0].status", "illegalMove"), "parcelState"],
    ["409 status", 409, conflict("status", "illegalMove"), "illegalMove"],
    ["409 eventReused", 409, conflict("event_id", "eventReused"), "eventReused"],
    ["500", 500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("T18 deliveryFailed %s answers %s", async (_name, status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await port.deliveryFailed(MISSION, failure)).toEqual({
      ok: false,
      reason,
      serverNow: NOW,
    });
  });

  it("T18 a lost answer is offline, and pickedUp keeps illegalMove on parcels[i].status", async () => {
    expect(
      await setup(async () => Promise.reject(new TypeError("cut"))).port.deliveryFailed(
        MISSION,
        failure,
      ),
    ).toMatchObject({ reason: "offline" });
    const { port } = setup(async () => json(409, conflict("parcels[0].status", "illegalMove")));
    expect(
      await port.pickedUp(MISSION, {
        eventId: EVENT,
        occurredAt: failure.occurredAt,
        barcodes: ["B"],
      }),
    ).toMatchObject({
      reason: "illegalMove",
    });
  });
});

describe("LIV-07 R401 T15 POST /v1/parcels/{id}/validation-requests", () => {
  const asked = { requested_at: "2026-12-15T09:59:00Z", validated_at: null };

  it("T15 sends the ask with no body and maps the answer; the mission item carries it too", async () => {
    const { port, fetchImpl } = setup(async () => json(200, asked));
    expect(await port.requestAgentValidation(MISSION, PARCEL)).toEqual({
      ok: true,
      validation: { requestedAt: asked.requested_at, validatedAt: null },
      serverNow: NOW,
    });
    const r = fetchImpl.mock.calls[0]![0];
    expect(r.method).toBe("POST");
    expect(new URL(r.url).pathname).toBe(`/v1/parcels/${PARCEL}/validation-requests`);
    expect(await r.clone().text()).toBe("");
    const m = wire({
      parcels: {
        count: 1,
        size: "small",
        weight_grams: 1,
        items: [
          {
            parcel_id: PARCEL,
            barcode: "B1",
            offline_check: null,
            agent_validation: { ...asked, validated_at: NOW },
          },
        ],
      },
    });
    expect(toMission(m as never).items[0]!.agentValidation).toEqual({
      requestedAt: asked.requested_at,
      validatedAt: NOW,
    });
  });

  it.each([
    [401, errorBody("AUTH_REQUIRED", []), "sessionEnded"],
    [404, errorBody("NOT_FOUND", []), "notFound"],
    [409, conflict("status", "illegalMove"), "illegalMove"],
    [500, errorBody("INTERNAL", []), "unavailable"],
  ])("T15 a %s answer to the ask is refused as %#", async (status, body, reason) => {
    const { port } = setup(async () => json(status, body));
    expect(await port.requestAgentValidation(MISSION, PARCEL)).toEqual({
      ok: false,
      reason,
      serverNow: NOW,
    });
  });

  it("T15 no answer to the ask is offline", async () => {
    const { port } = setup(async () => {
      throw new TypeError("cut");
    });
    expect(await port.requestAgentValidation(MISSION, PARCEL)).toMatchObject({ reason: "offline" });
  });
});

describe("LIV-06 #480 MissionParcel.outcome to the screens", () => {
  it("LIV-06 delivered and failed reach the screens; an API before the field reads as null", () => {
    const parcel = { barcode: "B", offline_check: null, agent_validation: null };
    const m = wire({ status: "arrived" }) as unknown as { parcels: { items: object[] } };
    m.parcels.items = [
      { ...parcel, parcel_id: "a", outcome: "delivered" },
      { ...parcel, parcel_id: "b", outcome: "failed" },
      { ...parcel, parcel_id: "c" },
    ];
    expect(toMission(m as never).items.map((i) => i.outcome)).toEqual([
      "delivered",
      "failed",
      null,
    ]);
  });
});

describe("#575 R502 the photo upload waits longer than the server takes to receive it", () => {
  const file = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
  const KEY = "99999999-9999-4999-8999-999999999999";
  const PHOTO_ID = "88888888-8888-4888-8888-888888888888";
  const after = (ms: number, answer: () => Response) =>
    new Promise<Response>((resolve) => setTimeout(() => resolve(answer()), ms));

  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("#575 an upload answered after 70 s succeeds with its photo id", async () => {
    expect(UPLOAD_TIMEOUT_MS).toBe(90_000);
    const { port, fetchImpl } = setup(() => after(70_000, () => json(201, { photo_id: PHOTO_ID })));
    const sent = port.uploadPhoto(MISSION, file, KEY);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await sent).toEqual({ ok: true, photoId: PHOTO_ID });
  });

  it("#575 the other routes still give up at 10 s", async () => {
    const { port, fetchImpl } = setup(() => after(70_000, () => json(200, {})));
    let out: unknown = null;
    void port
      .pickedUp(MISSION, { eventId: EVENT, occurredAt: NOW, barcodes: ["a"] })
      .then((r) => (out = r));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(out).toMatchObject({ ok: false, reason: "offline" });
  });
});
