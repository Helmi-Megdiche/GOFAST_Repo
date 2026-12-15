import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApiMissions, toMission } from "./missions";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const MISSION = "33333333-3333-4333-8333-333333333333";
const EVENT = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-12-15T10:00:00.000Z";
const OFFERED = "2026-12-15T09:59:00.000Z";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const errorBody = (code: string, fields: { name: string; reason: string }[] = []) => ({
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
  parcels: { count: 2, size: "small", weight_grams: 2000 },
  cash_to_collect_millimes: 48_500,
  proof_level: "codeOrAgentPhoneWithSignatureAndPhoto",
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
        options.signedIn === false ? null : { driverId: DRIVER, firstName: "Sami", deviceId: "d" },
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
      },
      delivery: {
        name: null,
        street: "Avenue Test",
        delegation: "Tunis Ville",
        note: null,
        latitude: 36.8,
        longitude: 10.18,
        window: null,
      },
      parcels: { count: 2, size: "small", weightGrams: 2000 },
      cashMillimes: 48_500,
      proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
      offeredAt: OFFERED,
      expiresAt: "2026-12-15T10:02:00.000Z",
    });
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

  it("LIV-06 a lost answer is unavailable: the same event id is sent again, the server replays by event", async () => {
    const { port } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await port.arrived(MISSION, event)).toMatchObject({ ok: false, reason: "unavailable" });
  });
});

describe("R303 offer timeout is the server's", () => {
  it("R303 expireDue does nothing and sends nothing", async () => {
    const { port, fetchImpl } = setup(async () => json(200, page([])));
    expect(await port.expireDue(Date.now())).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
