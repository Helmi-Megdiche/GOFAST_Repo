import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  canDecidePickupFee,
  canMoveParcel,
  decidePickupFee,
  fetchFailedPickups,
  canReschedule,
  fetchFailedDeliveries,
  incidentTab,
  rescheduleProblems,
  rescheduleWindow,
  windowFault,
  retryParcel,
  returnParcel,
  returnProposed,
  returnReason,
} from "./incidents";

// 26c-5 BO-08 BO-09 DR09 DR10: the pure parts of A09, failed pickups.

describe("incidentTab", () => {
  it.each([
    [null, "pickups"],
    ["pickups", "pickups"],
    ["deliveries", "deliveries"],
    ["x", "pickups"],
    ["", "pickups"],
  ])("tab=%s opens %s", (value, expected) => {
    expect(incidentTab(new URLSearchParams(value === null ? "" : `tab=${value}`))).toBe(expected);
  });
});

describe("canReschedule (DR10)", () => {
  it.each([
    ["operations", true],
    ["agent", true],
    ["logistics", true],
    ["admin", true],
    ["customer_service", false],
    ["management", false],
    ["accountant", false],
    ["cashier", false],
  ] as const)("%s: %s on a pickup_failed order", (role, expected) => {
    expect(canReschedule(role, "pickup_failed")).toBe(expected);
  });
  it("is false for any other state", () => {
    expect(canReschedule("operations", "confirmed")).toBe(false);
  });
});

describe("rescheduleWindow", () => {
  it("turns Tunis wall-clock times into UTC instants (UTC+1)", () => {
    expect(rescheduleWindow("2026-12-15", "09:00", "11:30")).toEqual({
      start_at: "2026-12-15T08:00:00.000Z",
      end_at: "2026-12-15T10:30:00.000Z",
    });
  });
  it("midnight in Tunis is 23:00 UTC the day before", () => {
    expect(rescheduleWindow("2026-12-15", "00:00", "00:30")).toEqual({
      start_at: "2026-12-14T23:00:00.000Z",
      end_at: "2026-12-14T23:30:00.000Z",
    });
  });
  it("gives the same instants whatever the machine time zone (no local-time API)", () => {
    const before = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      expect(rescheduleWindow("2026-12-15", "00:00", "11:30")).toEqual({
        start_at: "2026-12-14T23:00:00.000Z",
        end_at: "2026-12-15T10:30:00.000Z",
      });
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
  it("does not judge the order of the times: the server does", () => {
    expect(rescheduleWindow("2026-12-15", "11:00", "09:00")).toEqual({
      start_at: "2026-12-15T10:00:00.000Z",
      end_at: "2026-12-15T08:00:00.000Z",
    });
  });
  it.each([
    ["", "09:00", "10:00"],
    ["2026-12-15", "", "10:00"],
    ["2026-12-15", "09:00", ""],
    ["15/12/2026", "09:00", "10:00"],
    ["2026-13-45", "09:00", "10:00"],
    ["2026-12-15", "25:00", "10:00"],
  ])("%j %j %j is incomplete: nothing is sent", (d, s, e) => {
    expect(rescheduleWindow(d, s, e)).toBeNull();
  });
});

describe("rescheduleProblems", () => {
  it("names each missing or bad field", () => {
    expect(rescheduleProblems("", "", "")).toEqual(["date", "start", "end"]);
    expect(rescheduleProblems("2026-12-15", "", "10:00")).toEqual(["start"]);
    expect(rescheduleProblems("2026-02-30", "09:00", "")).toEqual(["date", "end"]);
    expect(rescheduleProblems("2026-12-15", "09:00", "10:00")).toEqual([]);
  });
});

// T18 BO-09 R501 R502 DR09 DR10: the failed deliveries tab.
const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a09";
const answering = (status: number, body: unknown = {}) => {
  const seen: { line: string; body: unknown }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      seen.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        body: text ? JSON.parse(text) : undefined,
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};
const refusal = (reason: string, name = "from") => ({
  error: { code: "X", message: "m", fields: [{ name, reason }], trace_id: "t" },
});

describe("fetchFailedDeliveries", () => {
  it("asks for the delivery_failed parcels, with the cursor when there is one", async () => {
    const { client, seen } = answering(200, { items: [], next_cursor: null });
    await fetchFailedDeliveries(client);
    await fetchFailedDeliveries(client, "c1");
    expect(seen.map((s) => s.line)).toEqual([
      "GET /v1/parcels?status=delivery_failed",
      "GET /v1/parcels?status=delivery_failed&cursor=c1",
    ]);
  });
  it("200 gives the items and the next cursor", async () => {
    const { client } = answering(200, { items: [{ barcode: "x" }], next_cursor: "n1" });
    expect(await fetchFailedDeliveries(client)).toEqual({
      status: "ok",
      items: [{ barcode: "x" }],
      nextCursor: "n1",
    });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [400, "rejected"],
    [500, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code);
    expect((await fetchFailedDeliveries(client)).status).toBe(expected);
  });
  it("a cut connection is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("cut");
      },
    });
    expect(await fetchFailedDeliveries(client)).toEqual({ status: "unavailable" });
  });
});

describe("canMoveParcel (DR10)", () => {
  it.each([
    ["operations", true],
    ["agent", true],
    ["logistics", true],
    ["admin", true],
    ["customer_service", false],
    ["management", false],
    ["accountant", false],
    ["cashier", false],
  ] as const)("%s: %s", (role, expected) => {
    expect(canMoveParcel(role)).toBe(expected);
  });
});

describe("returnProposed (R501)", () => {
  it.each([
    [0, 2, false],
    [1, 2, false],
    [2, 2, true],
    [3, 2, true],
    [2, 3, false],
    [3, 3, true],
    [1, 1, true],
  ])("%i failed tries of %i: %s", (attempts, attempts_max, expected) => {
    expect(returnProposed({ attempts, attempts_max })).toBe(expected);
  });
});

describe("returnReason", () => {
  it("is trimmed, 1 to 500 characters", () => {
    expect(returnReason("  Adresse fausse ")).toBe("Adresse fausse");
    expect(returnReason("   ")).toBeNull();
    expect(returnReason("a".repeat(500))).toHaveLength(500);
    expect(returnReason("a".repeat(501))).toBeNull();
  });
});

describe("retryParcel", () => {
  it("sends from delivery_failed", async () => {
    const { client, seen } = answering(200);
    expect(await retryParcel(client, ID)).toEqual({ status: "ok" });
    expect(seen).toEqual([
      { line: `POST /v1/parcels/${ID}/retry`, body: { from: "delivery_failed" } },
    ]);
  });
  it("an id that is not a uuid sends nothing", async () => {
    const { client, seen } = answering(200);
    expect(await retryParcel(client, "x")).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
  });
  it.each([
    [409, refusal("staleFrom"), { status: "refused", reason: "staleFrom" }],
    [409, refusal("notRetryable", "status"), { status: "refused", reason: "notRetryable" }],
    [409, refusal("busy", "request"), { status: "unavailable" }],
    [409, refusal("toRecover"), { status: "refused", reason: "toRecover" }],
    [
      422,
      refusal("attemptsExhausted", "attempts"),
      { status: "refused", reason: "attemptsExhausted" },
    ],
    [422, refusal("other"), { status: "rejected" }],
    [400, {}, { status: "rejected" }],
    [401, {}, { status: "unauthorized" }],
    [403, {}, { status: "forbidden" }],
    [404, {}, { status: "notFound" }],
    [500, {}, { status: "unavailable" }],
  ])("%i %j is %j", async (code, body, expected) => {
    const { client } = answering(code, body);
    expect(await retryParcel(client, ID)).toEqual(expected);
  });
  it("a cut connection is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("cut");
      },
    });
    expect(await retryParcel(client, ID)).toEqual({ status: "unavailable" });
  });
});

describe("returnParcel", () => {
  it("sends from and the trimmed reason", async () => {
    const { client, seen } = answering(200);
    expect(await returnParcel(client, ID, " Adresse fausse ")).toEqual({ status: "ok" });
    expect(seen).toEqual([
      {
        line: `POST /v1/parcels/${ID}/return`,
        body: { from: "delivery_failed", reason: "Adresse fausse" },
      },
    ]);
  });
  it("a blank reason sends nothing", async () => {
    const { client, seen } = answering(200);
    expect(await returnParcel(client, ID, "  ")).toEqual({ status: "rejected" });
    expect(seen).toEqual([]);
  });
  it.each([
    [409, refusal("staleFrom"), { status: "refused", reason: "staleFrom" }],
    [409, refusal("notReturnable", "status"), { status: "refused", reason: "notReturnable" }],
    [500, {}, { status: "unavailable" }],
  ])("%i %j is %j", async (code, body, expected) => {
    const { client } = answering(code, body);
    expect(await returnParcel(client, ID, "x")).toEqual(expected);
  });
});

// BOR5 R505 T43 DR09 DR10: the travel fee of a failed pickup.

describe("T43 R505 canDecidePickupFee (DR10)", () => {
  it.each(["operations", "agent", "logistics", "admin"] as const)("%s decides", (role) => {
    expect(canDecidePickupFee(role)).toBe(true);
  });
  it.each(["customer_service", "management", "accountant", "cashier"] as const)(
    "%s does not decide",
    (role) => {
      expect(canDecidePickupFee(role)).toBe(false);
    },
  );
});

describe("T43 R505 fetchFailedPickups", () => {
  it("asks for the pending fees, with the cursor when there is one", async () => {
    const { client, seen } = answering(200, { items: [], next_cursor: null });
    await fetchFailedPickups(client);
    await fetchFailedPickups(client, "c1");
    expect(seen.map((s) => s.line)).toEqual([
      "GET /v1/failed-pickups?fee=pending",
      "GET /v1/failed-pickups?fee=pending&cursor=c1",
    ]);
  });
  it("200 gives the items and the next cursor", async () => {
    const { client } = answering(200, { items: [{ id: "x" }], next_cursor: "n1" });
    expect(await fetchFailedPickups(client)).toEqual({
      status: "ok",
      items: [{ id: "x" }],
      nextCursor: "n1",
    });
  });
  it.each([
    [400, "rejected"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "unavailable"],
    [500, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code);
    expect((await fetchFailedPickups(client)).status).toBe(expected);
  });
});

describe("T43 R505 decidePickupFee", () => {
  const ID = "5c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
  const refused = (fields: { name: string; reason: string }[]) => ({
    error: { code: "STATE_CONFLICT", message: "x", fields, trace_id: "t" },
  });

  it.each(["charge", "waive"] as const)("posts %s on the failed pickup", async (decision) => {
    const { client, seen } = answering(200, { fee: decision === "charge" ? "charged" : "waived" });
    expect(await decidePickupFee(client, ID, decision)).toEqual({ status: "ok" });
    expect(seen.map((s) => s.line)).toEqual([`POST /v1/failed-pickups/${ID}/fee`]);
    expect(seen[0]!.body).toEqual({ decision });
  });
  it.each(["alreadyDecided", "notBillable"])("409 %s is a refusal", async (reason) => {
    const { client } = answering(409, refused([{ name: "decision", reason }]));
    expect(await decidePickupFee(client, ID, "charge")).toEqual({ status: "refused", reason });
  });
  it("409 request busy (#139) is unavailable: the same body goes again", async () => {
    const { client } = answering(409, refused([{ name: "request", reason: "busy" }]));
    expect((await decidePickupFee(client, ID, "charge")).status).toBe("unavailable");
  });
  it.each([
    [400, "rejected"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [500, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code);
    expect((await decidePickupFee(client, ID, "waive")).status).toBe(expected);
  });
  it("an id that is not one sends nothing", async () => {
    const { client, seen } = answering(200, {});
    expect((await decidePickupFee(client, "x", "waive")).status).toBe("notFound");
    expect(seen).toEqual([]);
  });
});

describe("R505 why a window cannot do", () => {
  const now = new Date("2026-12-15T09:00:00Z");
  const fault = (date: string, start: string, end: string) =>
    windowFault(rescheduleWindow(date, start, end)!, now);
  it("says the end before the start, then a window already over", () => {
    expect(fault("2026-12-16", "11:00", "09:00")).toBe("slotEndBeforeStart");
    expect(fault("2026-12-16", "11:00", "11:00")).toBe("slotEndBeforeStart");
    expect(fault("2026-12-15", "08:00", "10:00")).toBe("slotPast");
    expect(fault("2026-12-15", "09:00", "11:00")).toBeNull();
  });
});
