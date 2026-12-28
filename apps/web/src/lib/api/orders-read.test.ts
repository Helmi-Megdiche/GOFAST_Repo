import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "@fastgo/contract";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiClient } from "./client";
import { createApiOrders } from "./orders";
import { acceptanceOf, type CancelAcceptance } from "../data/cancel-option";
import { CLOSED_ACCOUNT_NAME } from "../data/order-model";

/**
 * GH-20 (20-c): the client's orders on the real API. Fake fetch, no network. Every status code the
 * contract lists for GET /v1/orders, GET /v1/orders/{id}, POST /v1/orders/{id}/cancel and
 * GET /v1/tracking/{number} has a case. Values are distinct on purpose (sender vs recipient, created
 * vs eta) so a swapped mapping fails a test.
 */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const CODE = "FG-5A1C-0002";
const ID = "0b6f7f0e-1111-4222-8333-444455556666";

type Order = components["schemas"]["Order"];
type Status = Order["status"];
type Option = Order["cancel_option"]["option"];
type Fee = components["schemas"]["CancelFee"];

const PARCEL: Order["parcels"][number] = {
  id: "p1",
  index: 1,
  barcode: "BC-1",
  type: "medium",
  weight_declared_g: 1500,
  weight_measured_g: null,
  weight_tolerance_g: 500,
  proof_level: "codeOrPhotoWithPosition",
  proof_at: null,
  status: "to_collect",
  attempts: 0,
  cod_millimes: 0,
};

/** The API's `cancel_option`: an amount for `withFee` only (7500, never the mock's constant). */
const quote = (
  option: Option,
  fee: number | null = option === "withFee" ? 7500 : null,
  travel?: number,
) => ({
  option,
  fee_millimes: fee,
  ...(travel === undefined ? {} : { travel_fees_millimes: travel }),
});

/** What the dialog sends for a fee: with `applies`, the amount it named (7500, as `quote`). */
const accept = (fee: Fee, millimes = 7500): CancelAcceptance =>
  fee === "applies" ? { acceptedFee: fee, acceptedFeeMillimes: millimes } : { acceptedFee: fee };

function apiOrder(over: Partial<Order> = {}): Order {
  return {
    id: ID,
    tracking_number: CODE,
    address_unconfirmed: false,
    departure: { zone_id: "z1", zone_name: "Tunis" },
    arrival: { zone_id: "z2", zone_name: "Sfax" },
    pickup_slot: { start_at: "2026-11-11T08:00:00Z", end_at: "2026-11-11T10:00:00Z" },
    status: "confirmed",
    service: "express",
    payment_mode: "cashPickup",
    freight_payer: "sender",
    total_millimes: 12500,
    cod_total_millimes: 0,
    lines: [
      { kind: "base", unit_millimes: 8000, count: 1, millimes: 8000 },
      { kind: "vat", unit_millimes: null, count: 1, millimes: null },
    ],
    created_at: "2026-11-10T08:00:00Z",
    eta_at: "2026-11-10T12:00:00Z",
    sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
    recipient: { name: "Sami Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
    parcels: [PARCEL],
    loss_reported: false,
    cancel: null,
    cancel_option: quote("free"),
    fragile: false,
    ...over,
  };
}

const apiTracking = (over: Record<string, unknown> = {}) => ({
  status: "confirmed",
  eta_at: "2026-11-10T12:00:00Z",
  history: [
    { status: "received", at: "2026-11-10T08:00:00Z" },
    { status: "confirmed", at: "2026-11-10T08:05:00Z" },
  ],
  from_city: "Tunis",
  to_city: "Sfax",
  parcel_count: 1,
  parcel_outcomes: ["to_collect"],
  ...over,
});

type Call = {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Headers;
  body: string;
};

function setup(respond: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const call: Call = {
      method: request.method,
      path: url.pathname,
      search: url.searchParams,
      headers: request.headers,
      body: await request.text(),
    };
    calls.push(call);
    return respond(call);
  });
  const orders = createApiOrders(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { calls, orders };
}

/** Answers the id lookup, the order and the tracking history the way the API does. */
const happy =
  (order = apiOrder(), tracking = apiTracking()) =>
  (call: Call) => {
    if (call.path === "/v1/orders") return json(200, { items: [order], next_cursor: null });
    if (call.path === `/v1/orders/${ID}`) return json(200, order);
    if (call.path === `/v1/tracking/${CODE}`) return json(200, tracking);
    return json(404, err("NOT_FOUND"));
  };

beforeEach(() => useMemoryStorage());

const FAILURES: [number, string][] = [
  [400, "VALIDATION_FAILED"],
  [403, "ACCESS_DENIED"],
  [500, "INTERNAL_ERROR"],
];

describe("api orders adapter, list (GET /v1/orders)", () => {
  const query = { filter: "all", month: null, q: "", page: 1 } as const;

  it("maps an order to a row, with the code, recipient, service, status, date and total", async () => {
    const { orders } = setup(() => json(200, { items: [apiOrder()], next_cursor: null }));
    const page = await orders.listOrders(SESSION, query);
    expect(page.rows).toEqual([
      {
        code: CODE,
        recipientName: "Sami Test",
        service: "express",
        status: "confirmed",
        createdAt: "2026-11-10T08:00:00Z",
        totalMillimes: 12500,
        codTotalMillimes: 0,
        returning: 0,
      },
    ]);
    expect(page).toMatchObject({ total: 1, accountTotal: 1, pages: 1, page: 1 });
    expect(page.months).toEqual(["2026-11"]);
  });

  it("follows next_cursor until the last page, asking 100 at a time", async () => {
    const { calls, orders } = setup((call) =>
      call.search.get("cursor") === "c2"
        ? json(200, {
            items: [apiOrder({ id: "b", tracking_number: "FG-5A1C-0003" })],
            next_cursor: null,
          })
        : json(200, { items: [apiOrder()], next_cursor: "c2" }),
    );
    const page = await orders.listOrders(SESSION, query);
    expect(page.accountTotal).toBe(2);
    expect(calls.map((c) => c.search.get("cursor"))).toEqual([null, "c2"]);
    expect(calls.every((c) => c.search.get("limit") === "100")).toBe(true);
  });

  it("filters, searches and pages the same way as the mock (shared function)", async () => {
    const items = [
      apiOrder({ id: "a", tracking_number: "FG-5A1C-0001", status: "delivered" }),
      apiOrder({ id: "b", tracking_number: "FG-5A1C-0002", status: "confirmed" }),
    ];
    const { orders } = setup(() => json(200, { items, next_cursor: null }));
    const inProgress = await orders.listOrders(SESSION, { ...query, filter: "inProgress" });
    expect(inProgress.rows.map((r) => r.code)).toEqual(["FG-5A1C-0002"]);
    expect(inProgress).toMatchObject({ total: 1, accountTotal: 2, inProgressCount: 1 });
    const found = await orders.listOrders(SESSION, { ...query, q: "fg 5a1c 0001" });
    expect(found.rows.map((r) => r.code)).toEqual(["FG-5A1C-0001"]);
  });

  it("an empty account is an empty page, not an error", async () => {
    const { orders } = setup(() => json(200, { items: [], next_cursor: null }));
    expect(await orders.listOrders(SESSION, query)).toMatchObject({
      rows: [],
      total: 0,
      accountTotal: 0,
      pages: 1,
    });
  });

  it("S4: a closed account (null recipient name) is a row with the closed-account marker, never a blank", async () => {
    const closed = apiOrder({
      recipient: { name: null, phone: null, address: null, city: null },
    });
    const { orders } = setup(() => json(200, { items: [closed], next_cursor: null }));
    expect((await orders.listOrders(SESSION, query)).rows[0]?.recipientName).toBe(
      CLOSED_ACCOUNT_NAME,
    );
  });

  it("S6: keeps the full list for the life of the screen; only fresh:true reads it again", async () => {
    const { calls, orders } = setup(() => json(200, { items: [apiOrder()], next_cursor: null }));
    await orders.listOrders(SESSION, query);
    await orders.listOrders(SESSION, { ...query, filter: "delivered" });
    await orders.listOrders(SESSION, { ...query, q: "sami" });
    expect(calls).toHaveLength(1);
    await orders.listOrders(SESSION, query, { fresh: true });
    expect(calls).toHaveLength(2);
  });

  it("S6: a failed read is not kept: the next call asks again", async () => {
    let failing = true;
    const { calls, orders } = setup(() =>
      failing
        ? json(500, err("INTERNAL_ERROR"))
        : json(200, { items: [apiOrder()], next_cursor: null }),
    );
    await expect(orders.listOrders(SESSION, query)).rejects.toBeInstanceOf(ServerError);
    failing = false;
    expect((await orders.listOrders(SESSION, query)).rows).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it("S6: a list that never ends is an error, not a silently cut list", async () => {
    const { calls, orders } = setup(() => json(200, { items: [apiOrder()], next_cursor: "again" }));
    await expect(orders.listOrders(SESSION, query)).rejects.toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(100);
  });

  it("401 throws the sign-in signal", async () => {
    const { orders } = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(orders.listOrders(SESSION, query)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it.each(FAILURES)("%i throws a server error with the trace id", async (status, code) => {
    const { orders } = setup(() => json(status, err(code)));
    await expect(orders.listOrders(SESSION, query)).rejects.toMatchObject({
      name: "ServerError",
      traceId: "tr-9",
    });
  });

  it("a cut connection throws NetworkError", async () => {
    const { orders } = setup(() => {
      throw new TypeError("offline");
    });
    await expect(orders.listOrders(SESSION, query)).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("R503: the list under deliveryFailed", () => {
  const all = { filter: "all", month: null, q: "", page: 1 } as const;
  const failed = { ...all, filter: "deliveryFailed" } as const;
  const bounded = { bounded: true, pageSize: 25 };
  const waiting = apiOrder({
    status: "in_transit",
    created_at: "2025-01-10T09:00:00Z",
    parcels: [PARCEL, { ...PARCEL, id: "p2", index: 2, status: "delivery_failed" }],
  });
  const other = apiOrder({ id: "b", tracking_number: "FG-5A1C-0003" });
  const reads = () => setup(() => json(200, { items: [waiting, other], next_cursor: null }));

  it("asks parcel_status with no period, and shows the flagged rows of any age", async () => {
    const { calls, orders } = reads();
    const page = await orders.listOrders(SESSION, failed, bounded);
    expect(calls[0]!.search.get("parcel_status")).toBe("delivery_failed");
    expect(calls[0]!.search.has("from") || calls[0]!.search.has("to")).toBe(false);
    // RV-32: the unflagged row stays out even if the server lost the filter.
    expect(page.rows.map((r) => [r.code, r.deliveryFailed])).toEqual([[CODE, true]]);
    expect(page.inProgressCount).toBeNull();
  });

  it("filters the month on what was read, and asks no order by its number", async () => {
    const { calls, orders } = reads();
    await orders.listOrders(SESSION, failed, bounded);
    expect((await orders.listOrders(SESSION, { ...failed, month: "2025-01" }, bounded)).total).toBe(
      1,
    );
    expect((await orders.listOrders(SESSION, { ...failed, month: "2025-02" }, bounded)).total).toBe(
      0,
    );
    const searched = { ...failed, q: "FG-5A1C-0003" };
    expect((await orders.listOrders(SESSION, searched, bounded)).total).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("is a read of its own: the period list and it never share rows", async () => {
    const { calls, orders } = reads();
    await orders.listOrders(SESSION, failed);
    await orders.listOrders(SESSION, all);
    await orders.listOrders(SESSION, failed);
    expect(calls.map((c) => c.search.get("parcel_status"))).toEqual([
      "delivery_failed",
      null,
      "delivery_failed",
    ]);
  });
});

describe("api orders adapter, detail (GET /v1/orders/{id})", () => {
  it("R207: carries each surcharge by name, and nothing when the order has no name for it", async () => {
    const read = async (surcharges?: components["schemas"]["Order"]["surcharges"]) => {
      const base = happy();
      const { orders } = setup((call) =>
        call.path === `/v1/orders/${ID}` ? json(200, apiOrder({ surcharges })) : base(call),
      );
      const result = await orders.getOrderDetail(SESSION, CODE);
      if (result.status !== "found") throw new Error("not found");
      return result.order.surcharges;
    };
    expect(
      await read([
        { code: "night", millimes: 1000, ceiling_millimes: 2000 },
        { code: "rain", millimes: 800, ceiling_millimes: 1500 },
      ]),
    ).toEqual([
      { code: "night", millimes: 1000 },
      { code: "rain", millimes: 800 },
    ]);
    expect(await read([])).toBeUndefined();
    expect(await read()).toBeUndefined();
  });

  it("finds the id by tracking number, reads the order and the history, and maps them", async () => {
    const { calls, orders } = setup(happy());
    const result = await orders.getOrderDetail(SESSION, CODE);
    expect(calls[0]?.search.get("tracking")).toBe(CODE);
    expect(calls.map((c) => c.path)).toEqual([
      "/v1/orders",
      `/v1/orders/${ID}`,
      `/v1/tracking/${CODE}`,
      `/v1/orders/${ID}/cash-receipts`,
    ]);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order).toMatchObject({
      code: CODE,
      createdAt: "2026-11-10T08:00:00Z",
      etaUtc: "2026-11-10T12:00:00Z",
      service: "express",
      status: "confirmed",
      lossReported: false,
      slipHref: expect.any(Function),
      sender: { name: "Amel Test", address: "1 rue A" },
      recipient: { name: "Sami Test", address: "2 rue B" },
      totalMillimes: 12500,
      paymentMode: "cashPickup",
      codTotalMillimes: 0,
      cancel: null,
      cancelOffer: { option: "free", travelFeesMillimes: null },
    });
    expect(result.order.priceLines).toEqual([
      { kind: "base", unitMillimes: 8000, count: 1, millimes: 8000 },
      { kind: "vat", unitMillimes: null, count: 1, millimes: null },
    ]);
    expect(result.order.timeline).toEqual([
      { kind: "order", status: "received", atUtc: "2026-11-10T08:00:00Z" },
      { kind: "order", status: "confirmed", atUtc: "2026-11-10T08:05:00Z" },
    ]);
    expect(result.order.parcels).toEqual([
      {
        index: 1,
        barcode: "BC-1",
        size: "medium",
        fragile: false,
        codMillimes: 0,
        status: "to_collect",
        attempts: 0,
        weightDeclaredG: 1500,
        weightMeasuredG: null,
        weightToleranceG: 500,
        weightOverTolerance: false,
        failureReason: null,
        proof: null,
      },
    ]);
    expect(result.order.proofsFailed).toBe(false);
  });

  it("CMD-10: the order's promo code is read for its discount row", async () => {
    const { orders } = setup(happy(apiOrder({ promo_code: "BIENVENUE" })));
    const result = await orders.getOrderDetail(SESSION, CODE);
    expect(result.status === "found" && result.order.promoCode).toBe("BIENVENUE");
  });

  const DONE: Order["parcels"][number] = { ...PARCEL, id: "p1", status: "handed_over" };
  const SECOND: Order["parcels"][number] = { ...DONE, id: "p2", index: 2, barcode: "BC-2" };
  const proofsOf =
    (items: unknown[], order = apiOrder({ parcels: [DONE, SECOND] })) =>
    (call: Call) =>
      call.path === `/v1/orders/${ID}/proofs` ? json(200, { items }) : happy(order)(call);
  const detailParcels = async (respond: (call: Call) => Response) => {
    const { calls, orders } = setup(respond);
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    return { calls, order: result.order };
  };

  it("SUI-05: a proof by code is matched to its parcel by parcel_id", async () => {
    const { calls, order } = await detailParcels(
      proofsOf([
        { parcel_id: "p2", captured_at: "2026-11-10T11:05:00Z", code_verified: true, images: [] },
      ]),
    );
    expect(calls.map((c) => c.path)).toContain(`/v1/orders/${ID}/proofs`);
    expect(order.parcels.map((p) => p.proof)).toEqual([
      null,
      { capturedAt: "2026-11-10T11:05:00Z", codeVerified: true, images: [] },
    ]);
    expect(order.proofsFailed).toBe(false);
  });

  it("SUI-05: photo and signature link to the image route, in the API's order", async () => {
    const { order } = await detailParcels(
      proofsOf([
        {
          parcel_id: "p1",
          captured_at: "2026-11-10T11:02:00Z",
          code_verified: false,
          images: [
            { id: "img-a", kind: "photo" },
            { id: "img-b", kind: "signature" },
          ],
        },
      ]),
    );
    expect(order.parcels[0]!.proof).toEqual({
      capturedAt: "2026-11-10T11:02:00Z",
      codeVerified: false,
      images: [
        { kind: "photo", src: "/v1/proofs/img-a/image" },
        { kind: "signature", src: "/v1/proofs/img-b/image" },
      ],
    });
  });

  it.each([
    ["a 500", () => json(500, err("INTERNAL_ERROR"))],
    ["a 404", () => json(404, err("NOT_FOUND"))],
    [
      "a cut connection",
      (): Response => {
        throw new TypeError("offline");
      },
    ],
  ])("SUI-05: %s on the proofs keeps the page and says they failed", async (_name, answer) => {
    const order = apiOrder({ parcels: [DONE] });
    const found = await detailParcels((call) =>
      call.path === `/v1/orders/${ID}/proofs` ? answer() : happy(order)(call),
    );
    expect(found.order.proofsFailed).toBe(true);
    expect(found.order.parcels[0]!.proof).toBeNull();
    expect(found.order.timeline).toHaveLength(2);
  });

  it("SUI-05: 401 on the proofs throws the sign-in signal", async () => {
    const order = apiOrder({ parcels: [DONE] });
    const { orders } = setup((call) =>
      call.path === `/v1/orders/${ID}/proofs`
        ? json(401, err("AUTH_REQUIRED"))
        : happy(order)(call),
    );
    await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("SUI-05: no proofs call before a parcel is handed over", async () => {
    const { calls, order } = await detailParcels(
      happy(apiOrder({ parcels: [{ ...PARCEL, status: "in_transit" }] })),
    );
    expect(calls.map((c) => c.path)).not.toContain(`/v1/orders/${ID}/proofs`);
    expect(order.proofsFailed).toBe(false);
  });

  it.each([
    ["free", quote("free"), { option: "free", travelFeesMillimes: null }],
    [
      "withFee",
      quote("withFee"),
      { option: "withFee", feeMillimes: 7500, travelFeesMillimes: null },
    ],
    ["mayHaveFee", quote("mayHaveFee"), { option: "mayHaveFee", travelFeesMillimes: null }],
    [
      "free with travel fees",
      quote("free", null, 5100),
      { option: "free", travelFeesMillimes: 5100 },
    ],
    [
      "withFee with no travel fee",
      quote("withFee", 7500, 0),
      { option: "withFee", feeMillimes: 7500, travelFeesMillimes: 0 },
    ],
    [
      "mayHaveFee with travel fees",
      quote("mayHaveFee", null, 10200),
      { option: "mayHaveFee", travelFeesMillimes: 10200 },
    ],
    ["claimOnly", quote("claimOnly"), { option: "claimOnly" }],
    ["none", quote("none"), { option: "none" }],
  ])(
    "GH-151: the offer %s comes from cancel_option, on the detail and on W16",
    async (_name, cancel_option, expected) => {
      const { orders } = setup(happy(apiOrder({ cancel_option })));
      const detail = await orders.getOrderDetail(SESSION, CODE);
      expect(detail.status === "found" && detail.order.cancelOffer).toEqual(expected);
      expect((await orders.getConfirmation(SESSION, CODE))?.cancelOffer).toEqual(expected);
    },
  );

  it.each([
    [quote("withFee"), { option: "withFee", feeMillimes: 7500, travelFeesMillimes: null }],
    [quote("free"), { option: "free", travelFeesMillimes: null }],
  ])("GH-151: an assigned order is what the API says, never a guess (%o)", async (q, expected) => {
    const { orders } = setup(happy(apiOrder({ status: "assigned", cancel_option: q })));
    const result = await orders.getOrderDetail(SESSION, CODE);
    expect(result.status === "found" && result.order.cancelOffer).toEqual(expected);
  });

  it("GH-151: an option the web does not know offers no cancel", async () => {
    const order = { ...apiOrder(), cancel_option: { option: "later", fee_millimes: null } };
    const { orders } = setup((call) =>
      call.path === "/v1/orders"
        ? json(200, { items: [order], next_cursor: null })
        : json(200, order),
    );
    expect((await orders.getConfirmation(SESSION, CODE))?.cancelOffer).toEqual({ option: "none" });
  });

  it.each([
    ["applies", 8000, undefined],
    ["none", null, undefined],
    ["backOfficeDecides", null, undefined],
    ["none", null, 5100],
  ] as [Fee, number | null, number | undefined][])(
    "GH-151 T43: a canceled order carries the stored record and the travel fees (%s, %s, %s)",
    async (fee, fee_millimes, travel) => {
      const order = apiOrder({
        status: "canceled",
        cancel: { at: "2026-11-10T09:00:00Z", fee, fee_millimes },
        cancel_option: {
          ...quote("none"),
          ...(travel === undefined ? {} : { travel_fees_millimes: travel }),
        },
      });
      const expected = {
        at: "2026-11-10T09:00:00Z",
        fee,
        feeMillimes: fee_millimes,
        travelFeesMillimes: travel ?? null,
      };
      const { orders } = setup(happy(order));
      const detail = await orders.getOrderDetail(SESSION, CODE);
      expect(detail.status === "found" && detail.order.cancel).toEqual(expected);
      expect((await orders.getConfirmation(SESSION, CODE))?.cancel).toEqual(expected);
    },
  );

  it.each([
    ["withFee with no amount", { cancel_option: quote("withFee", null) }],
    [
      "applies with no amount",
      { cancel: { at: "2026-11-10T09:00:00Z", fee: "applies" as const, fee_millimes: null } },
    ],
  ])("GH-151: %s is a server error, never a made-up amount", async (_name, over) => {
    const { orders } = setup(happy(apiOrder(over)));
    await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toBeInstanceOf(ServerError);
    await expect(orders.getConfirmation(SESSION, CODE)).rejects.toBeInstanceOf(ServerError);
  });

  it("GH-151: an amount left out of the answer is a server error too", async () => {
    // Off contract, so it cannot be built with the typed fixture.
    const order = { ...apiOrder(), cancel_option: { option: "withFee" } };
    const { orders } = setup((call) =>
      call.path === "/v1/orders"
        ? json(200, { items: [order], next_cursor: null })
        : json(200, order),
    );
    await expect(orders.getConfirmation(SESSION, CODE)).rejects.toBeInstanceOf(ServerError);
  });

  it("GH-151: parcels carry fragile, the measured weight and the R208 warning; no proof is shown", async () => {
    const order = apiOrder({
      fragile: true,
      parcels: [
        {
          ...PARCEL,
          weight_measured_g: 9000,
          proof_at: "2026-11-10T11:00:00Z",
          status: "handed_over",
        },
        { ...PARCEL, id: "p2", index: 2, barcode: "BC-2", weight_measured_g: 1500 },
      ],
    });
    const { orders } = setup(happy(order));
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order.parcels).toMatchObject([
      { fragile: true, weightMeasuredG: 9000, weightOverTolerance: true, proof: null },
      { fragile: true, weightMeasuredG: 1500, weightOverTolerance: false, proof: null },
    ]);
  });

  it("R208: the tolerance is the parcel's own (1 kg), not today's value", async () => {
    const order = apiOrder({
      parcels: [{ ...PARCEL, weight_tolerance_g: 1000, weight_measured_g: 2500 }],
    });
    const { orders } = setup(happy(order));
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order.parcels[0]).toMatchObject({
      weightToleranceG: 1000,
      weightOverTolerance: false,
    });
  });

  it("S7: loss_reported and attempts are read from the order, not left at their default", async () => {
    const order = apiOrder({
      loss_reported: true,
      parcels: [{ ...PARCEL, attempts: 2 }],
    });
    const { orders } = setup(happy(order));
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order.lossReported).toBe(true);
    expect(result.order.parcels[0]?.attempts).toBe(2);
  });

  it("S7: a lower-case number is normalized before the id lookup", async () => {
    const { calls, orders } = setup(happy());
    const result = await orders.getOrderDetail(SESSION, CODE.toLowerCase());
    expect(result.status).toBe("found");
    expect(calls[0]?.search.get("tracking")).toBe(CODE);
  });

  it("S1: a malformed number is notFound and nothing is sent (the API would answer 400)", async () => {
    const { calls, orders } = setup(() => json(400, err("VALIDATION_FAILED")));
    expect(await orders.getOrderDetail(SESSION, "nope")).toEqual({ status: "notFound" });
    expect(await orders.cancelOrder(SESSION, "nope", { acceptedFee: "none" })).toEqual({
      status: "notFound",
    });
    expect(calls).toHaveLength(0);
  });

  it("S4: a closed account (null names and addresses) shows the marker and no blank address", async () => {
    const closed = { name: null, phone: null, address: null, city: null };
    const { orders } = setup(happy(apiOrder({ sender: closed, recipient: closed })));
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order.sender).toEqual({ name: CLOSED_ACCOUNT_NAME, address: null });
    expect(result.order.recipient).toEqual({ name: CLOSED_ACCOUNT_NAME, address: null });
  });

  it("CMD-06 C03: the slip link is the order's PDF route, in the page's language", async () => {
    const { orders } = setup(happy());
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order.slipHref?.("fr")).toBe(`/v1/orders/${ID}/slip?lang=fr`);
    expect(result.order.slipHref?.("ar")).toBe(`/v1/orders/${ID}/slip?lang=ar`);
  });

  it("an unknown number (empty list) is notFound, and nothing else is asked", async () => {
    const { calls, orders } = setup(() => json(200, { items: [], next_cursor: null }));
    expect(await orders.getOrderDetail(SESSION, CODE)).toEqual({ status: "notFound" });
    expect(calls).toHaveLength(1);
  });

  it("404 on the order is notFound", async () => {
    const { orders } = setup((call) =>
      call.path === "/v1/orders"
        ? json(200, { items: [apiOrder()], next_cursor: null })
        : json(404, err("NOT_FOUND")),
    );
    expect(await orders.getOrderDetail(SESSION, CODE)).toEqual({ status: "notFound" });
  });

  it("401 throws the sign-in signal", async () => {
    const { orders } = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it.each(FAILURES)(
    "%i on the order throws a server error with the trace id",
    async (status, code) => {
      const { orders } = setup((call) =>
        call.path === "/v1/orders"
          ? json(200, { items: [apiOrder()], next_cursor: null })
          : json(status, err(code)),
      );
      await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toMatchObject({
        name: "ServerError",
        traceId: "tr-9",
      });
    },
  );

  it("a failing history read is an error, not a page without a timeline", async () => {
    const { orders } = setup((call) =>
      call.path === `/v1/tracking/${CODE}` ? json(500, err("INTERNAL_ERROR")) : happy()(call),
    );
    await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toBeInstanceOf(ServerError);
  });

  it("a cut connection throws NetworkError", async () => {
    const { orders } = setup(() => {
      throw new TypeError("offline");
    });
    await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("api orders adapter, cancel (POST /v1/orders/{id}/cancel)", () => {
  const cancelOk = (fee: string) => (call: Call) =>
    call.method === "POST" ? json(200, { status: "canceled", fee }) : happy()(call);

  it("sends accepted_fee in the body and no Idempotency-Key (replay by state), answers canceled with the fee", async () => {
    const { calls, orders } = setup(cancelOk("none"));
    const result = await orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" });
    expect(result).toEqual({ status: "canceled", fee: "none" });
    const post = calls.find((c) => c.method === "POST");
    expect(post?.path).toBe(`/v1/orders/${ID}/cancel`);
    expect(JSON.parse(post?.body ?? "{}")).toEqual({ accepted_fee: "none" });
    expect(post?.headers.get("idempotency-key")).toBeNull();
  });

  it.each([
    ["none", { accepted_fee: "none" }],
    ["backOfficeDecides", { accepted_fee: "backOfficeDecides" }],
    ["applies", { accepted_fee: "applies", accepted_fee_millimes: 7500 }],
  ] as [Fee, unknown][])(
    "GH-152 RV-05: sends the fee the customer accepted (%s), with the amount it saw only when the fee applies",
    async (fee, body) => {
      const { calls, orders } = setup(cancelOk(fee));
      await orders.cancelOrder(SESSION, CODE, accept(fee));
      const post = calls.find((c) => c.method === "POST");
      // toEqual on the parsed body: a key sent with null or 0 for a free cancel fails here.
      expect(JSON.parse(post?.body ?? "{}")).toEqual(body);
    },
  );

  it("409 claimOnly on a field other than status is notCancellable", async () => {
    const { orders } = setup((call) =>
      call.method === "POST"
        ? json(409, err("STATE_CONFLICT", [{ name: "other", reason: "claimOnly" }]))
        : happy()(call),
    );
    expect(await orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).toEqual({
      status: "notCancellable",
    });
  });

  it("an order already canceled answers 200 again: still canceled, with the recorded fee", async () => {
    const { orders } = setup(cancelOk("applies"));
    expect(await orders.cancelOrder(SESSION, CODE, accept("applies"))).toEqual({
      status: "canceled",
      fee: "applies",
    });
  });

  it("an unknown number is notFound without a POST", async () => {
    const { calls, orders } = setup(() => json(200, { items: [], next_cursor: null }));
    expect(await orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).toEqual({
      status: "notFound",
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("404 on the cancel is notFound", async () => {
    const { orders } = setup((call) =>
      call.method === "POST" ? json(404, err("NOT_FOUND")) : happy()(call),
    );
    expect(await orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).toEqual({
      status: "notFound",
    });
  });

  it.each([
    ["claimOnly", "claimOnly"],
    ["notCancellable", "notCancellable"],
  ])("409 with the reason %s is %s", async (reason, status) => {
    const { orders } = setup((call) =>
      call.method === "POST"
        ? json(409, err("STATE_CONFLICT", [{ name: "status", reason }]))
        : happy()(call),
    );
    expect(await orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).toEqual({ status });
  });

  it("409 with a reason we do not know is notCancellable (the page then shows the real state)", async () => {
    const { orders } = setup((call) =>
      call.method === "POST" ? json(409, err("STATE_CONFLICT")) : happy()(call),
    );
    expect(await orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).toEqual({
      status: "notCancellable",
    });
  });

  const FEE_REFUSED = () =>
    json(422, err("RULE_REFUSED", [{ name: "accepted_fee", reason: "feeRequired" }]));
  const AMOUNT_REFUSED = () =>
    json(422, err("RULE_REFUSED", [{ name: "accepted_fee_millimes", reason: "feeRequired" }]));

  it("GH-152 RV-05: the fee setting changed since the read: the 422 on the amount re-reads once and shows the new amount", async () => {
    const { calls, orders } = setup((call) =>
      call.method === "POST"
        ? AMOUNT_REFUSED()
        : happy(apiOrder({ cancel_option: quote("withFee", 8000) }))(call),
    );
    // Same fee kind (applies), new amount: ask again, never a server error (the old fee-only check).
    expect(await orders.cancelOrder(SESSION, CODE, accept("applies", 7500))).toEqual({
      status: "feeRequired",
      offer: { option: "withFee", feeMillimes: 8000, travelFeesMillimes: null },
    });
    expect(calls.filter((c) => c.path === `/v1/orders/${ID}` && c.method === "GET")).toHaveLength(
      1,
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("GH-152: a 422 on the amount and a re-read that names the refused amount again is a server error", async () => {
    const { calls, orders } = setup((call) =>
      call.method === "POST"
        ? AMOUNT_REFUSED()
        : happy(apiOrder({ cancel_option: quote("withFee") }))(call),
    );
    await expect(orders.cancelOrder(SESSION, CODE, accept("applies", 7500))).rejects.toBeInstanceOf(
      ServerError,
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it.each([
    ["mayHaveFee", "backOfficeDecides"],
    ["free", "none"],
  ] as [Option, Fee][])(
    "GH-152: a 422 on the amount whose one re-read shows %s asks again, then sends no amount",
    async (option, fee) => {
      let posts = 0;
      const { calls, orders } = setup((call) => {
        if (call.method !== "POST") return happy(apiOrder({ cancel_option: quote(option) }))(call);
        posts += 1;
        return posts === 1 ? AMOUNT_REFUSED() : json(200, { status: "canceled", fee });
      });
      const result = await orders.cancelOrder(SESSION, CODE, accept("applies", 7500));
      expect(result).toEqual({
        status: "feeRequired",
        offer: { option, travelFeesMillimes: null },
      });
      expect(calls.filter((c) => c.path === `/v1/orders/${ID}` && c.method === "GET")).toHaveLength(
        1,
      );
      if (result.status !== "feeRequired") throw new Error();
      expect(await orders.cancelOrder(SESSION, CODE, acceptanceOf(result.offer))).toEqual({
        status: "canceled",
        fee,
      });
      expect(calls.filter((c) => c.method === "POST").map((c) => JSON.parse(c.body))).toEqual([
        { accepted_fee: "applies", accepted_fee_millimes: 7500 },
        { accepted_fee: fee },
      ]);
    },
  );

  it("B2, RV-01, RV-12: every option x every accepted fee ends in at most two POSTs against a strict server", async () => {
    const options: Option[] = ["free", "withFee", "mayHaveFee", "claimOnly", "none"];
    const fees: Fee[] = ["none", "applies", "backOfficeDecides"];
    let cases = 0;
    for (const option of options) {
      for (const first of fees) {
        const serverFee: Fee =
          option === "free" ? "none" : option === "withFee" ? "applies" : "backOfficeDecides";
        // GH-152: strict on the amount too, as the API: 7500 with `applies`, none with any other fee.
        const serverAmount = serverFee === "applies" ? 7500 : undefined;
        const post = (call: Call) => {
          const body = JSON.parse(call.body) as {
            accepted_fee: string;
            accepted_fee_millimes?: number;
          };
          if (option === "claimOnly")
            return json(409, err("STATE_CONFLICT", [{ name: "status", reason: "claimOnly" }]));
          if (option === "none")
            return json(409, err("STATE_CONFLICT", [{ name: "status", reason: "notCancellable" }]));
          if (body.accepted_fee !== serverFee) return FEE_REFUSED();
          if (body.accepted_fee_millimes !== serverAmount) return AMOUNT_REFUSED();
          return json(200, { status: "canceled", fee: serverFee });
        };
        const { calls, orders } = setup((call) =>
          call.method === "POST"
            ? post(call)
            : happy(apiOrder({ cancel_option: quote(option) }))(call),
        );
        const label = `${option} first=${first}`;
        // A first `applies` names a stale amount (the setting changed since the page was read).
        let result = await orders.cancelOrder(SESSION, CODE, accept(first, 5000));
        let rounds = 1;
        // What the dialog does: show the answered offer, the customer accepts it, send it.
        while (result.status === "feeRequired" && rounds < 4) {
          result = await orders.cancelOrder(SESSION, CODE, acceptanceOf(result.offer));
          rounds += 1;
        }
        expect(result.status, label).not.toBe("feeRequired");
        expect(calls.filter((c) => c.method === "POST").length, label).toBeLessThanOrEqual(2);
        cases += 1;
      }
    }
    expect(cases).toBe(15);
  });

  it.each([
    ["claimOnly", "claimOnly", "none", { status: "claimOnly" }],
    ["none", "none", "none", { status: "notCancellable" }],
    [
      "mayHaveFee",
      "mayHaveFee",
      "none",
      { status: "feeRequired", offer: { option: "mayHaveFee", travelFeesMillimes: null } },
    ],
    [
      "withFee",
      "withFee",
      "none",
      {
        status: "feeRequired",
        offer: { option: "withFee", feeMillimes: 7500, travelFeesMillimes: null },
      },
    ],
    [
      "free",
      "free",
      "applies",
      { status: "feeRequired", offer: { option: "free", travelFeesMillimes: null } },
    ],
  ] as [string, Option, Fee, unknown][])(
    "B2: 422 then one re-read answers from cancel_option (%s)",
    async (_name, option, acceptedFee, expected) => {
      const { calls, orders } = setup((call) =>
        call.method === "POST"
          ? FEE_REFUSED()
          : happy(apiOrder({ cancel_option: quote(option) }))(call),
      );
      expect(await orders.cancelOrder(SESSION, CODE, accept(acceptedFee))).toEqual(expected);
      expect(calls.filter((c) => c.path === `/v1/orders/${ID}` && c.method === "GET")).toHaveLength(
        1,
      );
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    },
  );

  it.each([
    ["free", "none"],
    ["withFee", "applies"],
    ["mayHaveFee", "backOfficeDecides"],
  ] as [Option, Fee][])(
    "B2: a 422 and a re-read that wants the refused fee again (%s) is a server error",
    async (option, acceptedFee) => {
      const { calls, orders } = setup((call) =>
        call.method === "POST"
          ? FEE_REFUSED()
          : happy(apiOrder({ cancel_option: quote(option) }))(call),
      );
      await expect(orders.cancelOrder(SESSION, CODE, accept(acceptedFee))).rejects.toBeInstanceOf(
        ServerError,
      );
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    },
  );

  it("GH-151: a re-read that offers a fee with no amount is a server error", async () => {
    const { orders } = setup((call) =>
      call.method === "POST"
        ? FEE_REFUSED()
        : happy(apiOrder({ cancel_option: quote("withFee", null) }))(call),
    );
    await expect(orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).rejects.toBeInstanceOf(
      ServerError,
    );
  });

  it("422 with another reason is a server error, not a fee prompt", async () => {
    const { orders } = setup((call) =>
      call.method === "POST"
        ? json(422, err("RULE_REFUSED", [{ name: "x", reason: "other" }]))
        : happy()(call),
    );
    await expect(orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).rejects.toBeInstanceOf(
      ServerError,
    );
  });

  it("401 throws the sign-in signal", async () => {
    const { orders } = setup((call) =>
      call.method === "POST" ? json(401, err("AUTH_REQUIRED")) : happy()(call),
    );
    await expect(orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
  });

  it.each(FAILURES)("%i throws a server error with the trace id", async (status, code) => {
    const { orders } = setup((call) =>
      call.method === "POST" ? json(status, err(code)) : happy()(call),
    );
    await expect(orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).rejects.toMatchObject({
      name: "ServerError",
      traceId: "tr-9",
    });
  });

  it("a cut connection throws NetworkError (the page offers to try again and reads the state)", async () => {
    const { orders } = setup((call) => {
      if (call.method === "POST") throw new TypeError("offline");
      return happy()(call);
    });
    await expect(orders.cancelOrder(SESSION, CODE, { acceptedFee: "none" })).rejects.toBeInstanceOf(
      NetworkError,
    );
  });
});

describe("api orders adapter, public tracking (GET /v1/tracking/{number})", () => {
  it("maps the allowlist: status, eta, history, cities, counted parcels, outcomes", async () => {
    const { calls, orders } = setup(() =>
      json(200, apiTracking({ parcel_outcomes: ["delivered"] })),
    );
    const result = await orders.lookupTracking(CODE);
    expect(calls[0]?.path).toBe(`/v1/tracking/${CODE}`);
    expect(result).toEqual({
      status: "found",
      tracking: {
        status: "confirmed",
        etaUtc: "2026-11-10T12:00:00Z",
        history: [
          { status: "received", atUtc: "2026-11-10T08:00:00Z" },
          { status: "confirmed", atUtc: "2026-11-10T08:05:00Z" },
        ],
        fromCity: "Tunis",
        toCity: "Sfax",
        parcelCount: 1,
        parcelOutcomes: ["delivered"],
      },
    });
  });

  it("normalizes a lower-case number before asking", async () => {
    const { calls, orders } = setup(() => json(200, apiTracking()));
    await orders.lookupTracking("fg-5a1c-0002");
    expect(calls[0]?.path).toBe(`/v1/tracking/${CODE}`);
  });

  it("a badly formed number is invalid-format and nothing is sent", async () => {
    const { calls, orders } = setup(() => json(200, apiTracking()));
    expect(await orders.lookupTracking("nope")).toEqual({ status: "invalid-format" });
    expect(calls).toHaveLength(0);
  });

  it("404 is not-found", async () => {
    const { orders } = setup(() => json(404, err("NOT_FOUND")));
    expect(await orders.lookupTracking(CODE)).toEqual({ status: "not-found" });
  });

  it("400 (the server refuses the number) is invalid-format", async () => {
    const { orders } = setup(() => json(400, err("VALIDATION_FAILED")));
    expect(await orders.lookupTracking(CODE)).toEqual({ status: "invalid-format" });
  });

  it.each([
    [429, "TOO_MANY_ATTEMPTS"],
    [500, "INTERNAL_ERROR"],
  ])("%i is unavailable, never an exception on this public page", async (status, code) => {
    const { orders } = setup(() => json(status, err(code)));
    expect(await orders.lookupTracking(CODE)).toEqual({ status: "unavailable" });
  });

  it("a cut connection is unavailable", async () => {
    const { orders } = setup(() => {
      throw new TypeError("offline");
    });
    expect(await orders.lookupTracking(CODE)).toEqual({ status: "unavailable" });
  });
});

describe("api orders adapter, W16 confirmation (GH-137)", () => {
  it("GH-137 CMD-06 W16: name and pickup window from the API, the slip link of the order", async () => {
    const { calls, orders } = setup(happy());
    const confirmation = await orders.getConfirmation(SESSION, CODE);
    expect(confirmation?.slipHref?.("ar")).toBe(`/v1/orders/${ID}/slip?lang=ar`);
    expect(confirmation).toEqual({
      code: CODE,
      recipientName: "Sami Test",
      pickup: { startUtc: "2026-11-11T08:00:00Z", endUtc: "2026-11-11T10:00:00Z" },
      slipHref: expect.any(Function),
      status: "confirmed",
      cancelOffer: { option: "free", travelFeesMillimes: null },
      cancel: null,
    });
    // The card shows no history, so it does not read the public tracking.
    expect(calls.map((c) => c.path)).toEqual(["/v1/orders", `/v1/orders/${ID}`]);
  });

  it.each([
    ["received", "free"],
    ["assigned", "withFee"],
    ["canceled", "none"],
  ] as [Status, Option][])("GH-141 W16: %s gives the status", async (status, option) => {
    const { calls, orders } = setup(happy(apiOrder({ status, cancel_option: quote(option) })));
    expect(await orders.getConfirmation(SESSION, CODE)).toMatchObject({ status });
    expect(calls.map((c) => c.path)).toEqual(["/v1/orders", `/v1/orders/${ID}`]);
  });

  it("GH-137 W16: an answer with no pickup_slot gives no window", async () => {
    const { orders } = setup(happy(apiOrder({ pickup_slot: undefined })));
    expect((await orders.getConfirmation(SESSION, CODE))?.pickup).toBeNull();
  });

  it("GH-137: a closed account's recipient has the catalog key, not an empty name", async () => {
    const order = apiOrder({ recipient: { name: null, phone: null, address: null, city: null } });
    const { orders } = setup(happy(order));
    expect(await orders.getConfirmation(SESSION, CODE)).toMatchObject({
      recipientName: CLOSED_ACCOUNT_NAME,
    });
  });

  it("GH-137: unknown number answers null", async () => {
    const { orders } = setup(() => json(200, { items: [], next_cursor: null }));
    expect(await orders.getConfirmation(SESSION, CODE)).toBeNull();
  });

  it("GH-137 S2: a list row with another number is not the order asked for", async () => {
    const { calls, orders } = setup(happy(apiOrder({ tracking_number: "FG-AAAA-BBBB" })));
    expect(await orders.getConfirmation(SESSION, CODE)).toBeNull();
    expect(calls.map((c) => c.path)).toEqual(["/v1/orders"]);
  });

  it("GH-137: an order gone between the lookup and the read answers null", async () => {
    const { orders } = setup((call) =>
      call.path === "/v1/orders"
        ? json(200, { items: [apiOrder()], next_cursor: null })
        : json(404, err("NOT_FOUND")),
    );
    expect(await orders.getConfirmation(SESSION, CODE)).toBeNull();
  });

  it("GH-137: an empty code answers null and sends no request", async () => {
    const { calls, orders } = setup(happy());
    expect(await orders.getConfirmation(SESSION, "")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("GH-137: a malformed number answers null and sends no request", async () => {
    const { calls, orders } = setup(happy());
    expect(await orders.getConfirmation(SESSION, "nope")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("GH-137: 401 throws AuthRequiredError, 500 throws ServerError", async () => {
    const gone = setup(() => json(401, err("UNAUTHENTICATED")));
    await expect(gone.orders.getConfirmation(SESSION, CODE)).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
    const broken = setup(() => json(500, err("INTERNAL_ERROR")));
    await expect(broken.orders.getConfirmation(SESSION, CODE)).rejects.toBeInstanceOf(ServerError);
  });
});

describe("the merchant's bounded list (RC1)", () => {
  const query = { filter: "all", month: null, q: "", page: 1 } as const;
  const bounded = { bounded: true, pageSize: 25 };
  const OLD_CODE = "FG-7K4M-2QXP";
  const recent = () => apiOrder({ created_at: "2026-12-10T08:00:00Z", cod_total_millimes: 48_500 });
  const old = () => apiOrder({ tracking_number: OLD_CODE, created_at: "2025-03-01T08:00:00Z" });
  const listCalls = (calls: Call[]) => calls.filter((c) => c.path === "/v1/orders");
  const serve = (call: Call) =>
    call.search.get("tracking")
      ? json(200, { items: [old()], next_cursor: null })
      : json(200, { items: [recent()], next_cursor: null });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T10:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("sends from and to on every cursor page, and keeps the COD total", async () => {
    const { orders, calls } = setup((call) =>
      json(200, {
        items: [recent()],
        next_cursor: call.search.get("cursor") ? null : "c2",
      }),
    );
    const page = await orders.listOrders(SESSION, query, bounded);
    expect(calls.map((c) => [c.search.get("from"), c.search.get("to")])).toEqual([
      ["2026-11-22", "2026-12-22"],
      ["2026-11-22", "2026-12-22"],
    ]);
    expect(page.rows[0]?.codTotalMillimes).toBe(48_500);
  });

  it("sends no period for the customer's list", async () => {
    const { orders, calls } = setup(serve);
    await orders.listOrders(SESSION, query);
    expect(calls[0]?.search.has("from")).toBe(false);
    expect(calls[0]?.search.has("to")).toBe(false);
  });

  it("asks a full tracking number by ?tracking= and shows an order outside the period", async () => {
    const { orders, calls } = setup(serve);
    const page = await orders.listOrders(SESSION, { ...query, q: " fg-7k4m-2qxp " }, bounded);
    expect(page.rows.map((r) => r.code)).toEqual([OLD_CODE]);
    expect(calls.at(-1)?.search.get("tracking")).toBe(OLD_CODE);
  });

  it("drops an answer that does not carry the number asked for (RV-32)", async () => {
    const { orders } = setup(() => json(200, { items: [recent()], next_cursor: null }));
    const page = await orders.listOrders(SESSION, { ...query, q: OLD_CODE }, bounded);
    expect(page.rows).toEqual([]);
  });

  it("asks no tracking number for part of one, or for one the period holds", async () => {
    const { orders, calls } = setup(serve);
    await orders.listOrders(SESSION, { ...query, q: "7K4M" }, bounded);
    await orders.listOrders(SESSION, { ...query, q: CODE }, bounded);
    expect(calls.filter((c) => c.search.has("tracking"))).toEqual([]);
  });

  it("keeps the list per user and period", async () => {
    const { orders, calls } = setup(serve);
    await orders.listOrders(SESSION, query, bounded);
    await orders.listOrders(SESSION, { ...query, filter: "delivered" }, bounded);
    expect(listCalls(calls)).toHaveLength(1);
    await orders.listOrders(SESSION, { ...query, month: "2026-10" }, bounded);
    expect(listCalls(calls).at(-1)?.search.get("from")).toBe("2026-09-30");
    await orders.listOrders(
      { ...SESSION, userId: "usr-2" },
      { ...query, month: "2026-10" },
      bounded,
    );
    expect(listCalls(calls)).toHaveLength(3);
  });

  it("carries the COD of the order and of each parcel to the detail", async () => {
    const order = apiOrder({
      cod_total_millimes: 48_500,
      parcels: [{ ...PARCEL, cod_millimes: 48_500 }],
    });
    const { orders } = setup(happy(order));
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    expect(result.order.codTotalMillimes).toBe(48_500);
    expect(result.order.parcels[0]?.codMillimes).toBe(48_500);
  });
});

describe("R208 RA9: the merchant's answer to a new price", () => {
  const price = {
    status: "pending" as const,
    previous_total_millimes: 12500,
    total_millimes: 14500,
    asked_at: "2026-11-11T09:00:00Z",
    answered_at: null,
  };
  const row = apiOrder({ weight_price: price });
  const listed = (items: Order[]) => json(200, { items, next_cursor: null });

  it("R208 RA9: maps weight_price on the detail, and null when the order has none", async () => {
    for (const [order, expected] of [
      [
        row,
        {
          status: "pending",
          previousTotalMillimes: 12500,
          totalMillimes: 14500,
          askedAt: price.asked_at,
          answeredAt: null,
        },
      ],
      [apiOrder(), null],
    ] as const) {
      const { orders: port } = setup((call) => {
        if (call.path === "/v1/orders") return listed([order]);
        if (call.path === `/v1/orders/${ID}`) return json(200, { ...order, events: [] });
        return json(200, apiTracking());
      });
      const result = await port.getOrderDetail(SESSION, CODE);
      expect(result.status === "found" && result.order.weightPrice).toEqual(expected);
    }
  });

  it("R208 RA9: sends the decision with the total that was shown", async () => {
    for (const decision of ["accept", "refuse"] as const) {
      const { orders: port, calls } = setup((call) =>
        call.path === "/v1/orders" ? listed([row]) : json(200, price),
      );
      expect(await port.answerWeightPrice(SESSION, CODE, decision, 14500)).toEqual({
        status: "answered",
      });
      expect(calls.at(-1)).toMatchObject({
        path: `/v1/orders/${ID}/weight-price`,
        body: JSON.stringify({ decision, total_millimes: 14500 }),
      });
    }
  });

  it.each([
    [422, "RULE_REFUSED", "total_millimes", "quoteChanged", "changed"],
    [409, "STATE_CONFLICT", "decision", "notWaiting", "changed"],
    [409, "STATE_CONFLICT", "decision", "deliveryRunning", "running"],
    [404, "NOT_FOUND", "id", "unknown", "notFound"],
  ])("R208 RA9: a %i %s is told as %s", async (status, code, name, reason, expected) => {
    const { orders: port } = setup((call) =>
      call.path === "/v1/orders" ? listed([row]) : json(status, err(code, [{ name, reason }])),
    );
    expect(await port.answerWeightPrice(SESSION, CODE, "accept", 14500)).toEqual({
      status: expected,
    });
  });

  it("R208 RA9: a 401 asks to sign in, another refusal is a server fault", async () => {
    for (const [status, error] of [
      [401, AuthRequiredError],
      [409, ServerError],
      [422, ServerError],
      [500, ServerError],
    ] as const) {
      const { orders: port } = setup((call) =>
        call.path === "/v1/orders" ? listed([row]) : json(status, err("X")),
      );
      await expect(port.answerWeightPrice(SESSION, CODE, "accept", 14500)).rejects.toBeInstanceOf(
        error,
      );
    }
  });

  it("R208 RA9: lists the pending codes only, asking for them", async () => {
    const other = apiOrder({ id: "other", tracking_number: "FG-5A1C-0003", weight_price: null });
    const { orders: port, calls } = setup(() => listed([row, other]));
    expect(await port.listPricesToAnswer(SESSION)).toEqual([CODE]);
    expect(calls[0]!.search.get("weight_price")).toBe("pending");
  });
});

describe("ESP-07 api orders adapter: the rating of a delivery", () => {
  const DONE: Order["parcels"][number] = { ...PARCEL, status: "handed_over" };
  const delivered = apiOrder({ status: "delivered", parcels: [DONE] });
  const RATING = `/v1/orders/${ID}/rating`;
  const given = {
    state: "rated",
    open_until: null,
    driver_first_name: null,
    rated_by: "customer",
    rating: { stars: 4, tags: ["fast"], comment: "", rated_at: "2026-11-11T09:00:00Z" },
  };
  const view = {
    state: "rated",
    openUntilUtc: null,
    driverFirstName: null,
    ratedBy: "customer",
    rating: { stars: 4, tags: ["fast"], comment: "", ratedAtUtc: "2026-11-11T09:00:00Z" },
  };
  const answers =
    (rating: () => Response, order = delivered) =>
    (call: Call) => {
      if (call.path === RATING) return rating();
      if (call.path === `/v1/orders/${ID}/proofs`) return json(200, { items: [] });
      return happy(order)(call);
    };
  const detail = async (respond: (call: Call) => Response) => {
    const { calls, orders } = setup(respond);
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    return { calls, order: result.order };
  };
  const input = { stars: 4, tags: ["fast" as const], comment: "" };

  it("ESP-07 reads the rating of a delivered order", async () => {
    const { order } = await detail(answers(() => json(200, given)));
    expect(order.rating).toEqual(view);
  });

  it("ESP-07 does not ask for the rating of an order that is not delivered", async () => {
    const { calls, order } = await detail(happy());
    expect(order.rating).toBeNull();
    expect(calls.map((c) => c.path)).not.toContain(RATING);
  });

  it("ESP-07 a failed read hides the card, a 401 is the sign-in signal", async () => {
    const failed = await detail(answers(() => json(500, err("INTERNAL_ERROR"))));
    expect(failed.order.rating).toBeNull();
    const { orders } = setup(answers(() => json(401, err("AUTH_REQUIRED"))));
    await expect(orders.getOrderDetail(SESSION, CODE)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("ESP-07 PUT sends the stars, words and comment", async () => {
    const { calls, orders } = setup(answers(() => json(200, given)));
    expect(await orders.rateOrder(SESSION, CODE, input)).toEqual({ status: "rated", rating: view });
    const put = calls.find((c) => c.path === RATING)!;
    expect(put.method).toBe("PUT");
    expect(JSON.parse(put.body)).toEqual(input);
  });

  it.each(["alreadyRated", "notDelivered", "ratingClosed"] as const)(
    "ESP-07 a 409 %s is a refusal",
    async (reason) => {
      const { orders } = setup(
        answers(() => json(409, err("STATE_CONFLICT", [{ name: "stars", reason }]))),
      );
      expect(await orders.rateOrder(SESSION, CODE, input)).toEqual({ status: "refused", reason });
    },
  );

  it("ESP-07 404 is notFound, 401 and 500 are errors, a cut is a NetworkError", async () => {
    const put = (respond: () => Response) =>
      setup(answers(respond)).orders.rateOrder(SESSION, CODE, input);
    expect(await put(() => json(404, err("NOT_FOUND")))).toEqual({ status: "notFound" });
    await expect(put(() => json(401, err("AUTH_REQUIRED")))).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
    await expect(put(() => json(500, err("INTERNAL_ERROR")))).rejects.toBeInstanceOf(ServerError);
    await expect(
      put(() => {
        throw new TypeError("cut");
      }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it("ESP-07 the recipient link reads its rating and PATCHes the stars", async () => {
    const link = (rating: unknown) => ({
      tracking_number: CODE,
      status: "delivered",
      eta_at: null,
      history: [],
      locale: "fr",
      sender_name: null,
      amount_due_millimes: 0,
      address: "2 rue B",
      landmark: null,
      instructions: "",
      parcels: [],
      rating,
    });
    const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";
    const { calls, orders } = setup((call) =>
      json(200, link(call.method === "PATCH" ? { state: "rated", stars: 5 } : null)),
    );
    const read = await orders.lookupRecipientLink(TOKEN);
    expect(read.status === "found" && read.link.rating).toBeNull();
    const sent = await orders.updateRecipientLink(TOKEN, { rating: 5 });
    expect(sent.status === "found" && sent.link.rating).toEqual({ state: "rated", stars: 5 });
    expect(JSON.parse(calls[1]!.body)).toEqual({ rating: 5 });
  });

  it.each(["alreadyRated", "notDelivered"] as const)(
    "ESP-07 a 409 %s on rating is that refusal",
    async (reason) => {
      const { orders } = setup(() =>
        json(409, err("STATE_CONFLICT", [{ name: "rating", reason }])),
      );
      expect(await orders.updateRecipientLink("Fx7kM2qPzR9tLw3NvB8cYa", { rating: 2 })).toEqual({
        status: "refused",
        reason,
      });
    },
  );
});

describe("LIV-08 api orders adapter: the cash receipts", () => {
  const PATH = `/v1/orders/${ID}/cash-receipts`;
  const item = {
    paid_by: "sender",
    amount_millimes: 12_500,
    freight_millimes: 12_500,
    cod_millimes: 0,
    paid_at: "2026-11-10T09:00:00Z",
  };
  const mapped = {
    paidBy: "sender",
    amountMillimes: 12_500,
    freightMillimes: 12_500,
    codMillimes: 0,
    paidAtUtc: "2026-11-10T09:00:00Z",
  };
  const detail = async (answer: () => Response | Promise<Response>) => {
    const { orders } = setup((call) => (call.path === PATH ? answer() : happy()(call)));
    const result = await orders.getOrderDetail(SESSION, CODE);
    if (result.status !== "found") throw new Error("not found");
    return result.order.cashReceipts;
  };

  it("maps the receipts of the order", async () => {
    expect(await detail(() => json(200, { items: [item] }))).toEqual([mapped]);
  });

  it.each([
    ["a 500", () => json(500, err("INTERNAL_ERROR"))],
    ["a 404", () => json(404, err("NOT_FOUND"))],
    ["a cut", () => Promise.reject(new TypeError("cut"))],
  ] as const)("%s keeps the page and reads as null", async (_name, answer) => {
    expect(await detail(answer)).toBeNull();
  });

  it("a 401 throws the sign-in signal", async () => {
    await expect(detail(() => json(401, err("AUTH_REQUIRED")))).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
  });

  it.each([
    ["absent", {}, []],
    [
      "given",
      { cash_receipts: [{ ...item, paid_by: "recipient" }] },
      [{ ...mapped, paidBy: "recipient" }],
    ],
  ])("on the recipient link, %s", async (_name, extra, expected) => {
    const { orders } = setup(() =>
      json(200, {
        tracking_number: CODE,
        status: "delivered",
        eta_at: null,
        history: [],
        locale: "fr",
        sender_name: null,
        amount_due_millimes: 0,
        address: "2 rue B",
        landmark: null,
        instructions: "",
        parcels: [],
        ...extra,
      }),
    );
    const read = await orders.lookupRecipientLink("Fx7kM2qPzR9tLw3NvB8cYa");
    expect(read.status === "found" && read.link.cashReceipts).toEqual(expected);
  });
});

describe("CMD-11: api orders adapter, the copy (GET /v1/orders/{id}/copy)", () => {
  const address = { text: "1 rue A", landmark: "", pin: null, zone_id: null };
  const party = { name: "Amel Test", phone: "+21698000001", address };
  const body: components["schemas"]["OrderCopy"] = {
    sender: party,
    recipient: { ...party, instructions: "", sms_locale: "ar" },
    parcel: {
      type: "medium",
      parcels: [{ weight_g: 2500 }],
      content: "Livres",
      declared_value_millimes: null,
      fragile: false,
      packaging: false,
      cod_millimes: [0],
    },
    service: "express",
  };
  const answering = (copy: () => Response) =>
    setup((call) => (call.path.endsWith("/copy") ? copy() : happy()(call)));

  it("reads the order's id by its tracking number, then the copy", async () => {
    const { calls, orders } = answering(() => json(200, body));
    const result = await orders.getOrderCopy(SESSION, CODE);
    expect(calls.map((c) => c.path)).toEqual(["/v1/orders", `/v1/orders/${ID}/copy`]);
    expect(result).toMatchObject({
      status: "found",
      copy: {
        sender: { address: { zoneId: null, text: "1 rue A" } },
        recipient: { smsLanguage: "ar" },
        parcel: { weightsG: [2500], codMillimes: [0], declaredValueMillimes: null },
        service: "express",
      },
    });
  });

  it("404 is notFound; 401 and 500 throw", async () => {
    const at = (status: number) =>
      answering(() => json(status, err("X"))).orders.getOrderCopy(SESSION, CODE);
    expect(await at(404)).toEqual({ status: "notFound" });
    await expect(at(401)).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(at(500)).rejects.toBeInstanceOf(ServerError);
  });
});
