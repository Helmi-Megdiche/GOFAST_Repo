import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  canCancel,
  canConfirm,
  cancelBody,
  canceledFeeKey,
  cancelChoices,
  cancelOrder,
  confirmOrder,
  rescheduleBody,
  rescheduleOrder,
} from "./order-actions";

// 26c-2 BO-03 BO-04 DR05 DR06: the two actions of the order screens, as the screens read their answers.
const answering = (status: number, body: unknown = {}) => {
  const seen: { line: string; body: unknown; key: string | null }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      seen.push({
        line: `${request.method} ${url.pathname}`,
        body: text ? JSON.parse(text) : undefined,
        key: request.headers.get("Idempotency-Key"),
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};
const refusal = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "t" },
});
const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";

describe("canConfirm (DR05)", () => {
  it.each([
    ["operations", true],
    ["agent", true],
    ["admin", true],
    ["logistics", false],
    ["customer_service", false],
    ["management", false],
    ["accountant", false],
    ["cashier", false],
  ] as const)("%s on a received order: %s", (role, expected) => {
    expect(canConfirm(role, "received")).toBe(expected);
  });
  it("only a received order", () => {
    expect(canConfirm("agent", "confirmed")).toBe(false);
    expect(canConfirm("agent", "canceled")).toBe(false);
  });
});

describe("canCancel (DR06, the API's roles)", () => {
  it.each([
    ["operations", true],
    ["agent", true],
    ["logistics", true],
    ["admin", true],
    ["customer_service", false],
    ["management", false],
    ["accountant", false],
    ["cashier", false],
  ] as const)("%s on a free cancel: %s", (role, expected) => {
    expect(canCancel(role, "confirmed", "free")).toBe(expected);
  });
  it.each(["claimOnly", "none"] as const)("no cancel for %s", (option) => {
    expect(canCancel("admin", "confirmed", option)).toBe(false);
  });
  it.each(["free", "withFee", "mayHaveFee"] as const)("%s can be canceled", (option) => {
    expect(canCancel("admin", "confirmed", option)).toBe(true);
  });
});

describe("DR06 T29: canCancel and logistics on an order that waits for an agent (PROVISIONAL)", () => {
  it.each([
    ["logistics", "received", false],
    ["logistics", "confirmed", true],
    ["agent", "received", true],
    ["admin", "received", true],
  ] as const)("%s on %s: %s", (role, status, expected) => {
    expect(canCancel(role, status, "free")).toBe(expected);
  });
});

describe("cancelChoices", () => {
  it("free: free only", () => {
    expect(cancelChoices({ option: "free", fee_millimes: null })).toEqual([{ fee: "none" }]);
  });
  it("withFee: free (first, the default) or the fee with the amount of the order", () => {
    expect(cancelChoices({ option: "withFee", fee_millimes: 5000 })).toEqual([
      { fee: "none" },
      { fee: "applies", millimes: 5000 },
    ]);
  });
  it("withFee with no amount offers no fee: nothing is invented", () => {
    expect(cancelChoices({ option: "withFee", fee_millimes: null })).toEqual([{ fee: "none" }]);
  });
  it("mayHaveFee: free or left to the back-office", () => {
    expect(cancelChoices({ option: "mayHaveFee", fee_millimes: null })).toEqual([
      { fee: "none" },
      { fee: "backOfficeDecides" },
    ]);
  });
  it.each(["claimOnly", "none"] as const)("%s: none", (option) => {
    expect(cancelChoices({ option, fee_millimes: null })).toEqual([]);
  });
});

describe("cancelBody", () => {
  it("none: no amount", () => {
    expect(cancelBody({ fee: "none" })).toEqual({ accepted_fee: "none" });
  });
  it("applies: the amount of the order goes with it", () => {
    expect(cancelBody({ fee: "applies", millimes: 5000 })).toEqual({
      accepted_fee: "applies",
      accepted_fee_millimes: 5000,
    });
  });
  it("backOfficeDecides: no amount", () => {
    expect(cancelBody({ fee: "backOfficeDecides" })).toEqual({
      accepted_fee: "backOfficeDecides",
    });
  });
});

describe("confirmOrder", () => {
  it("posts to the order, no body and no Idempotency-Key (replay by state)", async () => {
    const { client, seen } = answering(200, { id: ID });
    expect(await confirmOrder(client, ID)).toEqual({ status: "ok" });
    expect(seen).toEqual([{ line: `POST /v1/orders/${ID}/confirm`, body: undefined, key: null }]);
  });
  it("409 is a refusal: not waiting for confirmation", async () => {
    const { client } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "status", reason: "notWaitingForConfirmation" }]),
    );
    expect(await confirmOrder(client, ID)).toEqual({
      status: "refused",
      reason: "notWaitingForConfirmation",
    });
  });
  it("409 request busy (#139) is unavailable, to try again with the same request", async () => {
    const { client, seen } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    );
    expect(await confirmOrder(client, ID)).toEqual({ status: "unavailable" });
    expect(seen).toHaveLength(1);
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [400, "rejected"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code, refusal("X"));
    expect(await confirmOrder(client, ID)).toEqual({ status: expected });
  });
  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("cut");
      },
    });
    expect(await confirmOrder(client, ID)).toEqual({ status: "unavailable" });
  });
  it("an id that is not a uuid is not found, with no call", async () => {
    const { client, seen } = answering(200);
    expect(await confirmOrder(client, "x")).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
  });
});

describe("cancelOrder", () => {
  it("posts the body of the choice and returns the fee recorded", async () => {
    const { client, seen } = answering(200, { status: "canceled", fee: "applies" });
    expect(await cancelOrder(client, ID, { fee: "applies", millimes: 5000 })).toEqual({
      status: "ok",
      fee: "applies",
    });
    expect(seen).toEqual([
      {
        line: `POST /v1/orders/${ID}/cancel`,
        body: { accepted_fee: "applies", accepted_fee_millimes: 5000 },
        key: null,
      },
    ]);
  });
  it("409 request busy (#139) is unavailable, not a refusal", async () => {
    const { client } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    );
    expect(await cancelOrder(client, ID, { fee: "none" })).toEqual({ status: "unavailable" });
  });
  it("409 claimOnly", async () => {
    const { client } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "status", reason: "claimOnly" }]),
    );
    expect(await cancelOrder(client, ID, { fee: "none" })).toEqual({
      status: "refused",
      reason: "claimOnly",
    });
  });
  it("409 with any other reason is notCancellable", async () => {
    const { client } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "status", reason: "notCancellable" }]),
    );
    expect(await cancelOrder(client, ID, { fee: "none" })).toEqual({
      status: "refused",
      reason: "notCancellable",
    });
  });
  it.each(["accepted_fee", "accepted_fee_millimes"])("422 feeRequired on %s", async (name) => {
    const { client } = answering(422, refusal("RULE_REFUSED", [{ name, reason: "feeRequired" }]));
    expect(await cancelOrder(client, ID, { fee: "none" })).toEqual({
      status: "refused",
      reason: "feeRequired",
    });
  });
  it("a 422 with another reason is rejected like a 400, not a fee question", async () => {
    const { client } = answering(422, refusal("RULE_REFUSED", [{ name: "x", reason: "other" }]));
    expect(await cancelOrder(client, ID, { fee: "none" })).toEqual({ status: "rejected" });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [500, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code, refusal("X"));
    expect(await cancelOrder(client, ID, { fee: "none" })).toEqual({ status: expected });
  });
});

describe("rescheduleOrder (DR10, 26a)", () => {
  const window = { start_at: "2026-12-15T08:00:00.000Z", end_at: "2026-12-15T10:00:00.000Z" };
  it("body: from is pickup_failed, the window, the reason only when typed", () => {
    expect(rescheduleBody(window, "")).toEqual({ from: "pickup_failed", slot: window });
    expect(rescheduleBody(window, "  Client absent  ")).toEqual({
      from: "pickup_failed",
      slot: window,
      reason: "Client absent",
    });
  });
  it("200 is ok; x-replay is state, so no Idempotency-Key is sent", async () => {
    const { client, seen } = answering(200, { id: ID, status: "confirmed", pickup_slot: window });
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({ status: "ok" });
    expect(seen).toEqual([
      {
        line: `POST /v1/orders/${ID}/reschedule`,
        body: { from: "pickup_failed", slot: window },
        key: null,
      },
    ]);
  });
  it("422 slotInvalid on slot", async () => {
    const { client } = answering(
      422,
      refusal("RULE_REFUSED", [{ name: "slot", reason: "slotInvalid" }]),
    );
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({
      status: "refused",
      reason: "slotInvalid",
    });
  });
  it("422 slotInvalid on service.slot: the delivery slot is over", async () => {
    const { client } = answering(
      422,
      refusal("RULE_REFUSED", [{ name: "service.slot", reason: "slotInvalid" }]),
    );
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({
      status: "refused",
      reason: "deliverySlotOver",
    });
  });
  it("a 422 with an unknown reason is rejected, like a 400", async () => {
    const { client } = answering(422, refusal("RULE_REFUSED", [{ name: "x", reason: "other" }]));
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({ status: "rejected" });
  });
  it("409 staleFrom", async () => {
    const { client } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "from", reason: "staleFrom" }]),
    );
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({
      status: "refused",
      reason: "staleFrom",
    });
  });
  it("409 busy is unavailable: the same body is sent again by the same button", async () => {
    const { client } = answering(
      409,
      refusal("STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    );
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({ status: "unavailable" });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [400, "rejected"],
    [500, "unavailable"],
  ])("%i is %s", async (code, status) => {
    const { client } = answering(code, refusal("X"));
    expect(await rescheduleOrder(client, ID, window, "")).toEqual({ status });
  });
  it("a bad id is not found, with no call", async () => {
    const { client, seen } = answering(200);
    expect(await rescheduleOrder(client, "nope", window, "")).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
  });
});

describe("T43 R505: the fee line of a canceled order", () => {
  const key = (fee: "none" | "applies" | "backOfficeDecides", travel?: number) =>
    canceledFeeKey({
      cancel: { at: "2026-12-10T09:00:00Z", fee, fee_millimes: fee === "applies" ? 5000 : null },
      cancel_option: {
        option: "none",
        fee_millimes: null,
        ...(travel === undefined ? {} : { travel_fees_millimes: travel }),
      },
    });

  it("'none' only when no travel fee is left to pay; a missing amount is unknown", () => {
    expect([key("none", 0), key("backOfficeDecides", 0)]).toEqual(["none", "none"]);
    expect([key("none", 5000), key("none")]).toEqual([
      "noneApartFromTravel",
      "noneApartFromTravel",
    ]);
    expect([key("backOfficeDecides", 5000), key("backOfficeDecides")]).toEqual([
      "backOfficeDecides",
      "backOfficeDecides",
    ]);
    expect([key("applies", 0), key("applies", 5000)]).toEqual(["applies", "applies"]);
  });
});
