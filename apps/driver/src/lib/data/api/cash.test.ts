import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "@fastgo/contract";
import { createApiCash, toSession } from "./cash";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-333333333333";
const MISSION = "44444444-4444-4444-8444-444444444444";
const KEY = "55555555-5555-4555-8555-555555555555";
const AT = "2026-12-16T10:00:00.000Z";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const errorBody = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "t1" },
});
const money = (n: number) => n;

/** A recorded `CashSession` of the contract. */
const wireSession = (
  overrides: Partial<components["schemas"]["CashSession"]> = {},
): components["schemas"]["CashSession"] => ({
  id: SESSION,
  driver: { id: DRIVER, name: "Sami" },
  status: "open",
  opened_at: AT,
  handover_due_at: "2026-12-17T17:00:00.000Z",
  late: false,
  expected: {
    total_millimes: money(180_000),
    b2b_millimes: money(168_500),
    b2c_millimes: money(11_500),
    cod_millimes: money(168_500),
    freight_millimes: money(11_500),
  },
  ceilings: {
    b2b: { held_millimes: 168_500, ceiling_millimes: 1_000_000, state: "ok" },
    b2c: { held_millimes: 11_500, ceiling_millimes: 500_000, state: "ok" },
  },
  declared_millimes: null,
  declared_at: null,
  counted_millimes: null,
  counted_at: null,
  counted_by: null,
  count_reason: null,
  gap_millimes: null,
  driver_confirmed_at: null,
  driver_agreed: null,
  driver_reason: null,
  driver_answer_due_at: null,
  settled_without_driver: false,
  resolution: null,
  escalation: null,
  receipts: [],
  ...overrides,
});
const wireEntry = (): components["schemas"]["CashEntry"] => ({
  id: "66666666-6666-4666-8666-666666666666",
  mission_id: MISSION,
  tracking_number: "FG-T4HN-8RWA",
  parcel_id: null,
  segment: "b2c",
  kind: "freight",
  expected_millimes: 11_500,
  collected_millimes: 11_500,
  reason: null,
  collected_at: AT,
});
const wireMissionCash = (
  overrides: Partial<components["schemas"]["MissionCash"]> = {},
): components["schemas"]["MissionCash"] => ({
  mission_id: MISSION,
  session_id: SESSION,
  expected_millimes: 48_500,
  collected_millimes: 40_000,
  reason: "paidLess",
  reason_note: null,
  entered_at: AT,
  ...overrides,
});

function setup(handler: (request: Request) => Promise<Response>, signedIn = true) {
  const fetchImpl = vi.fn(handler);
  const port = createApiCash(
    {
      currentSession: () =>
        signedIn
          ? { driverId: DRIVER, firstName: "Sami", deviceId: "d", managerPhone: null }
          : null,
    },
    { fetch: fetchImpl, baseUrl: "http://d.test", locale: () => "fr", onServerTime: () => {} },
  );
  return { port, fetchImpl };
}
const bodyOf = async (request: Request) => JSON.parse(await request.clone().text()) as unknown;

beforeEach(() => vi.clearAllMocks());

describe("R702 GH-466 the answer delay", () => {
  it("toSession keeps the due time and the settled-without-the-driver mark", () => {
    const mapped = toSession(
      wireSession({
        driver_answer_due_at: "2026-12-18T16:00:00Z",
        settled_without_driver: true,
      }),
    );
    expect(mapped.driverAnswerDueAt).toBe("2026-12-18T16:00:00Z");
    expect(mapped.settledWithoutDriver).toBe(true);
  });
});

describe("LIV-09 cash session mapping (contract CashSession to the screens' session)", () => {
  it("LIV-09 maps the totals, the ceilings, the due time and the late mark", () => {
    const s = toSession(wireSession());
    expect(s).toMatchObject({
      id: SESSION,
      status: "open",
      handoverDueAt: "2026-12-17T17:00:00.000Z",
      late: false,
      expected: { total: 180_000, b2b: 168_500, b2c: 11_500, cod: 168_500, freight: 11_500 },
      ceilings: { b2b: { heldMillimes: 168_500, ceilingMillimes: 1_000_000, state: "ok" } },
      entries: [],
    });
  });

  it("T27 maps the count, the gap (negative), the driver's answer and both receipts", () => {
    const s = toSession(
      wireSession({
        status: "gapPending",
        ceilings: null,
        counted_millimes: 170_000,
        counted_at: AT,
        counted_by: { id: "c1", name: "Hana" },
        count_reason: "billet manquant",
        gap_millimes: -10_000,
        driver_confirmed_at: AT,
        driver_agreed: false,
        driver_reason: "Je ne suis pas d'accord",
        receipts: [
          { number: "RC-1", party: "driver", issued_at: AT },
          { number: "RC-2", party: "cashier", issued_at: AT },
        ],
      }),
    );
    expect(s.ceilings).toBeNull();
    expect(s.countedBy).toEqual({ id: "c1", name: "Hana" });
    expect(s.gapMillimes).toBe(-10_000);
    expect(s.driverAgreed).toBe(false);
    expect(s.receipts).toEqual([
      { number: "RC-1", party: "driver", issuedAt: AT },
      { number: "RC-2", party: "cashier", issuedAt: AT },
    ]);
  });

  it("LIV-09 maps the entries of a detail", () => {
    const s = toSession({ ...wireSession(), entries: [wireEntry()] });
    expect(s.entries).toEqual([
      {
        id: "66666666-6666-4666-8666-666666666666",
        missionId: MISSION,
        trackingCode: "FG-T4HN-8RWA",
        parcelId: null,
        segment: "b2c",
        kind: "freight",
        expectedMillimes: 11_500,
        collectedMillimes: 11_500,
        reason: null,
        collectedAt: AT,
      },
    ]);
  });
});

describe("LIV-09 reads", () => {
  it("LIV-09 sessions sends the statuses repeated, follows the cursor and maps every page", async () => {
    const urls: string[] = [];
    const { port } = setup(async (request) => {
      urls.push(request.url);
      return urls.length === 1
        ? json(200, { items: [wireSession()], next_cursor: "c2" })
        : json(200, {
            items: [wireSession({ id: "77777777-7777-4777-8777-777777777777" })],
            next_cursor: null,
          });
    });
    const out = await port.sessions(["open", "declared"]);
    expect(out).toHaveLength(2);
    expect(urls[0]).toContain("status=open&status=declared");
    expect(urls[1]).toContain("cursor=c2");
  });

  it("R702 GH-466 the settled gaps still to answer are asked with their own filter", async () => {
    const urls: string[] = [];
    const { port } = setup(async (request) => {
      urls.push(request.url);
      return json(200, {
        items: [wireSession({ status: "closed", settled_without_driver: true })],
        next_cursor: null,
      });
    });
    expect(await port.settledUnanswered()).toHaveLength(1);
    expect(urls[0]).toContain("settled_unanswered=true");
    expect(urls[0]).not.toContain("status=");
  });

  it("LIV-09 a failed read throws, never an empty list (RV-28)", async () => {
    const { port } = setup(async () => json(500, errorBody("INTERNAL_ERROR")));
    await expect(port.sessions()).rejects.toThrow();
  });

  it("LIV-09 session is null on a 404 and throws on any other failure", async () => {
    expect(
      await setup(async () => json(404, errorBody("NOT_FOUND"))).port.session(SESSION),
    ).toBeNull();
    await expect(setup(async () => json(503, {})).port.session(SESSION)).rejects.toThrow();
  });

  it("LIV-09 nothing is read when nobody is signed in", async () => {
    const { port, fetchImpl } = setup(async () => json(200, {}), false);
    await expect(port.sessions()).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("T27 R702 declare and confirm", () => {
  it("T27 declare posts the amount with its key and maps the declared session", async () => {
    const { port, fetchImpl } = setup(async () =>
      json(
        200,
        wireSession({
          status: "declared",
          declared_millimes: 180_000,
          declared_at: AT,
          ceilings: null,
        }),
      ),
    );
    const out = await port.declare(SESSION, 180_000, KEY);
    expect(out.ok && out.value.status).toBe("declared");
    const request = fetchImpl.mock.calls[0]?.[0] as Request;
    expect(new URL(request.url).pathname).toBe(`/v1/cash-sessions/${SESSION}/handover`);
    expect(request.headers.get("Idempotency-Key")).toBe(KEY);
    expect(await bodyOf(request)).toEqual({ declared_millimes: 180_000 });
  });

  it.each([
    [409, errorBody("STATE_CONFLICT", [{ name: "status", reason: "notOpen" }]), "notOpen"],
    [422, errorBody("RULE_REFUSED", [{ name: "session", reason: "noCash" }]), "noCash"],
    [404, errorBody("NOT_FOUND"), "notFound"],
    [409, errorBody("KEY_REUSED"), "invalidRequest"],
    [409, errorBody("STATE_CONFLICT", [{ name: "request", reason: "busy" }]), "unavailable"],
    [401, errorBody("AUTH_REQUIRED"), "unavailable"],
    [503, {}, "unavailable"],
  ])("T27 declare %s answers %s", async (status, body, reason) => {
    const { port } = setup(async () => json(status as number, body));
    expect(await port.declare(SESSION, 1, KEY)).toEqual({ ok: false, reason });
  });

  it("T27 a lost answer is offline, so the same key is sent again", async () => {
    const { port } = setup(async () => {
      throw new TypeError("network");
    });
    expect(await port.declare(SESSION, 1, KEY)).toEqual({ ok: false, reason: "offline" });
  });

  it("T27 confirm sends agree, and the reason only when given, and maps both receipts", async () => {
    const closed = wireSession({
      status: "gapPending",
      ceilings: null,
      driver_agreed: false,
      receipts: [
        { number: "RC-1", party: "driver", issued_at: AT },
        { number: "RC-2", party: "cashier", issued_at: AT },
      ],
    });
    const { port, fetchImpl } = setup(async () => json(200, closed));
    const out = await port.confirm(SESSION, { agree: false, reason: "Je compte 180" }, KEY);
    expect(out.ok && out.value.receipts).toHaveLength(2);
    expect(await bodyOf(fetchImpl.mock.calls[0]?.[0] as Request)).toEqual({
      agree: false,
      reason: "Je compte 180",
    });
    await port.confirm(SESSION, { agree: true }, KEY);
    expect(await bodyOf(fetchImpl.mock.calls[1]?.[0] as Request)).toEqual({ agree: true });
  });

  it.each([
    [409, errorBody("STATE_CONFLICT", [{ name: "status", reason: "notCounted" }]), "notCounted"],
    [
      422,
      errorBody("RULE_REFUSED", [{ name: "reason", reason: "reasonRequired" }]),
      "reasonRequired",
    ],
  ])("T27 confirm %s answers %s", async (status, body, reason) => {
    const { port } = setup(async () => json(status as number, body));
    expect(await port.confirm(SESSION, { agree: false }, KEY)).toEqual({ ok: false, reason });
  });
});

describe("T27 LIV-08 enter the mission cash (POST /v1/missions/{id}/cash)", () => {
  it("T27 null is sent as null, with the key, and the answer is mapped", async () => {
    const { port, fetchImpl } = setup(async () =>
      json(200, wireMissionCash({ collected_millimes: 48_500, reason: null })),
    );
    const out = await port.enterMissionCash(MISSION, { collectedMillimes: null }, KEY);
    expect(out).toEqual({
      ok: true,
      value: {
        missionId: MISSION,
        sessionId: SESSION,
        expectedMillimes: 48_500,
        collectedMillimes: 48_500,
        reason: null,
        reasonNote: null,
        enteredAt: AT,
      },
    });
    const request = fetchImpl.mock.calls[0]?.[0] as Request;
    expect(new URL(request.url).pathname).toBe(`/v1/missions/${MISSION}/cash`);
    expect(request.headers.get("Idempotency-Key")).toBe(KEY);
    expect(await bodyOf(request)).toEqual({ collected_millimes: null });
  });

  it("T27 an amount, a reason and a note are sent in snake_case", async () => {
    const { port, fetchImpl } = setup(async () =>
      json(200, wireMissionCash({ reason: "other", reason_note: "pas de monnaie" })),
    );
    const out = await port.enterMissionCash(
      MISSION,
      { collectedMillimes: 40_000, reason: "other", reasonNote: "pas de monnaie" },
      KEY,
    );
    expect(out.ok && out.value.reasonNote).toBe("pas de monnaie");
    expect(await bodyOf(fetchImpl.mock.calls[0]?.[0] as Request)).toEqual({
      collected_millimes: 40_000,
      reason: "other",
      reason_note: "pas de monnaie",
    });
  });

  it.each([
    [409, errorBody("STATE_CONFLICT", [{ name: "status", reason: "notFinished" }]), "notFinished"],
    [409, errorBody("STATE_CONFLICT", [{ name: "status", reason: "notOpen" }]), "notOpen"],
    [
      409,
      errorBody("STATE_CONFLICT", [{ name: "status", reason: "alreadyEntered" }]),
      "alreadyEntered",
    ],
    [422, errorBody("RULE_REFUSED", [{ name: "mission", reason: "noCash" }]), "noCash"],
    [
      422,
      errorBody("RULE_REFUSED", [{ name: "reason", reason: "reasonRequired" }]),
      "reasonRequired",
    ],
    [
      400,
      errorBody("VALIDATION_FAILED", [{ name: "reason_note", reason: "required" }]),
      "reasonRequired",
    ],
    [
      400,
      errorBody("VALIDATION_FAILED", [{ name: "collected_millimes", reason: "invalid" }]),
      "invalidRequest",
    ],
    [409, errorBody("KEY_REUSED"), "invalidRequest"],
    [404, errorBody("NOT_FOUND"), "notFound"],
    [401, errorBody("AUTH_REQUIRED"), "unavailable"],
    [500, errorBody("INTERNAL_ERROR"), "unavailable"],
  ])("T27 %s answers %s", async (status, body, reason) => {
    const { port } = setup(async () => json(status as number, body));
    expect(await port.enterMissionCash(MISSION, { collectedMillimes: 1 }, KEY)).toEqual({
      ok: false,
      reason,
    });
  });

  it("T27 a 200 that is not a MissionCash is unavailable, a lost answer is offline", async () => {
    expect(
      await setup(async () => json(200, { nope: true })).port.enterMissionCash(
        MISSION,
        { collectedMillimes: null },
        KEY,
      ),
    ).toEqual({ ok: false, reason: "unavailable" });
    const lost = setup(async () => {
      throw new TypeError("x");
    });
    expect(await lost.port.enterMissionCash(MISSION, { collectedMillimes: null }, KEY)).toEqual({
      ok: false,
      reason: "offline",
    });
  });
});
