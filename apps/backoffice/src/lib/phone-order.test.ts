import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  PICKUP_WINDOWS,
  canCreateOrder,
  emptyForm,
  fetchCatalog,
  findCustomer,
  keepsKey,
  nextAttempt,
  parseCount,
  codeReason,
  emptyAddress,
  orderBody,
  placeOrder,
  problems,
  quoteKey,
  quoteRequest,
  requestQuote,
  sendCallerCode,
  setCount,
  verifyCallerCode,
  slotOptions,
  zoneOptions,
  type PhoneOrderForm,
} from "./phone-order";

// BO-04 DR04: the phone order. The body builders, the validation and the way the screen reads each answer of the API.

const answering = (status: number, body: unknown = {}) => {
  const seen: { line: string; search: string; body: unknown; key: string | null }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      seen.push({
        line: `${request.method} ${url.pathname}`,
        search: url.search,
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

// 2026-12-10 08:00 UTC = 09:00 in Tunis.
const NOW = Date.parse("2026-12-10T08:00:00Z");
const ZONE_A = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
const ZONE_B = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02";
const CUSTOMER_ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a09";
const QUOTE_ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a10";
const SLOTS = slotOptions(NOW);

const located = (text: string, zoneId?: string, pin: { x: number; y: number } | null = null) => ({
  ...emptyAddress(),
  text,
  confirmed: true,
  zoneId,
  pin,
});
const PIN_A = { x: 10.1805, y: 36.7988 };
const PIN_B = { x: 10.1806, y: 36.7989 };

const filled = (over: Partial<PhoneOrderForm> = {}): PhoneOrderForm => ({
  ...emptyForm("Yasmine B."),
  sender: {
    name: "Yasmine B.",
    address: located("Avenue Habib Bourguiba", ZONE_A),
    landmark: "Près du café",
    slotId: SLOTS[1]!.id,
  },
  recipient: {
    name: "Rim A.",
    phone: "50 123 112",
    address: located("Lac 2, immeuble Omega", ZONE_B),
    landmark: "",
    instructions: "Sonner deux fois",
    smsLocale: "ar",
  },
  parcelType: "small",
  count: "1",
  weights: ["2"],
  cod: [""],
  content: "Documents",
  service: "standard",
  payment: "cashPickup",
  termsAccepted: true,
  ...over,
});
const QUOTE = {
  id: QUOTE_ID,
  total_millimes: 8330,
} as Parameters<typeof orderBody>[1];
const CUSTOMER = {
  id: CUSTOMER_ID,
  phone: "+21620123456",
  kind: "customer" as const,
  name: "Yasmine B.",
};

describe("slotOptions: the back-office copy of the web's example windows", () => {
  it("has the same eight example windows, and lists only the ones that have not started", () => {
    expect(PICKUP_WINDOWS).toHaveLength(8);
    // 09:00 Tunis today has started (the clock is 09:00): the first listed window is 11:00 to 13:00.
    expect(SLOTS).toHaveLength(7);
    expect(SLOTS[0]).toMatchObject({
      startUtc: "2026-12-10T10:00:00.000Z",
      endUtc: "2026-12-10T12:00:00.000Z",
    });
    expect(slotOptions(Date.parse("2026-12-10T20:00:00Z"))).toHaveLength(4);
  });
});

describe("setCount: one weight and one COD entry for each parcel", () => {
  it("grows and shrinks the lists, and keeps what was typed", () => {
    const three = setCount(filled({ weights: ["2"], cod: ["45"] }), "3");
    expect(three.weights).toEqual(["2", "", ""]);
    expect(three.cod).toEqual(["45", "", ""]);
    expect(setCount(three, "2").weights).toEqual(["2", ""]);
  });

  it("keeps the lists while the count is not a usable number", () => {
    const form = filled();
    expect(setCount(form, "").weights).toEqual(["2"]);
    expect(setCount(form, "11").weights).toEqual(["2"]);
    expect(setCount(form, "11").count).toBe("11");
  });
});

describe("problems: what is missing before a quote or an order", () => {
  const ctx = { kind: "customer" as const, locale: "fr" as const, slots: SLOTS };

  it("is empty for a complete form", () => {
    expect(problems(filled(), ctx)).toEqual({});
  });

  it("names each missing field with a code of forms.errors", () => {
    const found = problems(
      {
        ...emptyForm(""),
        sender: { name: "", address: emptyAddress(), landmark: "", slotId: "" },
        recipient: {
          name: "",
          phone: "12",
          address: emptyAddress(),
          landmark: "",
          instructions: "",
          smsLocale: "fr",
        },
      },
      ctx,
    );
    expect(found).toMatchObject({
      senderName: "required",
      senderAddress: "required",
      senderZone: "required",
      senderSlot: "slotRequired",
      recipientName: "required",
      recipientPhone: "phoneInvalid",
      recipientAddress: "required",
      recipientZone: "required",
      parcelType: "parcelTypeRequired",
      "weight:0": "weightInvalid",
      content: "required",
      service: "serviceRequired",
      payment: "paymentRequired",
      terms: "termsRequired",
    });
  });

  it("refuses a pickup window that is not in the current list", () => {
    expect(
      problems(filled({ sender: { ...filled().sender, slotId: "2026-12-10T05:00:00.000Z" } }), ctx),
    ).toMatchObject({ senderSlot: "slotPast" });
  });

  it("checks the count, each weight, the declared value and each COD amount", () => {
    expect(problems(filled({ count: "0" }), ctx)).toMatchObject({ count: "countInvalid" });
    expect(problems(filled({ count: "11" }), ctx)).toMatchObject({ count: "countInvalid" });
    expect(problems(filled({ weights: ["2,55"] }), ctx)).toMatchObject({
      "weight:0": "weightInvalid",
    });
    expect(problems(filled({ weights: ["0"] }), ctx)).toMatchObject({
      "weight:0": "weightInvalid",
    });
    expect(problems(filled({ declaredValue: "abc" }), ctx)).toMatchObject({
      declaredValue: "declaredValueInvalid",
    });
    expect(problems(filled({ cod: ["x"] }), { ...ctx, kind: "merchant" })).toMatchObject({
      "cod:0": "declaredValueInvalid",
    });
    // A customer has no COD: whatever sits in the list is not read.
    expect(problems(filled({ cod: ["x"] }), ctx)).toEqual({});
  });

  it("asks for a delivery slot only for a scheduled service, and for the freight terms only for cashDelivery", () => {
    expect(problems(filled({ service: "scheduled" }), ctx)).toMatchObject({
      deliverySlot: "slotRequired",
    });
    expect(problems(filled({ service: "scheduled", deliverySlotId: SLOTS[2]!.id }), ctx)).toEqual(
      {},
    );
    expect(problems(filled({ payment: "cashDelivery" }), ctx)).toMatchObject({
      freight: "freightPayerRequired",
    });
    expect(
      problems(filled({ payment: "cashDelivery", freightQuoteId: QUOTE_ID }), {
        ...ctx,
        quote: QUOTE,
      }),
    ).toEqual({});
  });

  it("R607: the freight terms count only for the quote they were ticked for (RV-05)", () => {
    const cash = filled({ payment: "cashDelivery", freightQuoteId: QUOTE_ID });
    const other = { id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a99", total_millimes: 9000 };
    // No quote shown: the box cannot count. Another quote (recalculated, or another amount): the tick is not for it.
    expect(problems(cash, ctx)).toMatchObject({ freight: "freightPayerRequired" });
    expect(problems(cash, { ...ctx, quote: other })).toMatchObject({
      freight: "freightPayerRequired",
    });
    expect(problems(cash, { ...ctx, quote: QUOTE })).toEqual({});
    expect(orderBody(cash, other, CUSTOMER, "fr", SLOTS)).toBeNull();
  });

  it("does not let a customer pay on account", () => {
    expect(problems(filled({ payment: "account" }), ctx)).toMatchObject({
      payment: "paymentRequired",
    });
    expect(problems(filled({ payment: "account" }), { ...ctx, kind: "merchant" })).toEqual({});
  });
});

describe("quoteRequest and quoteKey: only the priced fields", () => {
  it("is the contract's QuoteRequest, weights in grams, the picked délégation and no pin", () => {
    expect(
      quoteRequest(
        filled({
          count: "2",
          weights: ["2", "0,5"],
          cod: ["", ""],
          fragile: true,
          declaredValue: "48,500",
        }),
        "fr",
        SLOTS,
      ),
    ).toEqual({
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 2000 }, { weight_g: 500 }],
      packaging: false,
      fragile: true,
      declared_value_millimes: 48500,
      departure: { text: "Avenue Habib Bourguiba", landmark: "Près du café", zone_id: ZONE_A },
      arrival: { text: "Lac 2, immeuble Omega", landmark: "", zone_id: ZONE_B },
      // R207: the chosen pickup slot decides the night surcharge.
      pickup_start_at: SLOTS[1]!.startUtc,
    });
  });

  it("R207: without a chosen pickup slot no start is sent, and another slot is another price", () => {
    const none = filled({ sender: { ...filled().sender, slotId: "" } });
    expect(quoteRequest(none, "fr", SLOTS)).not.toHaveProperty("pickup_start_at");
    const later = filled({ sender: { ...filled().sender, slotId: SLOTS[2]!.id } });
    expect(quoteKey(later, "fr", SLOTS)).not.toBe(quoteKey(filled(), "fr", SLOTS));
  });

  it("is null while a priced field is missing or unreadable", () => {
    expect(quoteRequest(filled({ service: "" }), "fr", SLOTS)).toBeNull();
    expect(quoteRequest(filled({ weights: ["x"] }), "fr", SLOTS)).toBeNull();
    expect(quoteRequest(filled({ declaredValue: "x" }), "fr", SLOTS)).toBeNull();
    expect(
      quoteRequest(
        filled({ recipient: { ...filled().recipient, address: located("Lac 2, immeuble Omega") } }),
        "fr",
        SLOTS,
      ),
    ).toBeNull();
    expect(quoteKey(filled({ service: "" }), "fr", SLOTS)).toBeNull();
  });

  it("changes with a priced field and not with the others (the quote is dropped only when the price may differ)", () => {
    const key = quoteKey(filled(), "fr", SLOTS);
    expect(key).not.toBeNull();
    expect(quoteKey(filled({ fragile: true }), "fr", SLOTS)).not.toBe(key);
    expect(quoteKey(filled({ packaging: true }), "fr", SLOTS)).not.toBe(key);
    expect(quoteKey(filled({ weights: ["3"] }), "fr", SLOTS)).not.toBe(key);
    expect(quoteKey(filled({ service: "express" }), "fr", SLOTS)).not.toBe(key);
    expect(
      quoteKey(
        filled({ recipient: { ...filled().recipient, address: located("Autre", ZONE_B) } }),
        "fr",
        SLOTS,
      ),
    ).not.toBe(key);
    expect(
      quoteKey(filled({ content: "Autre contenu", payment: "cashDelivery" }), "fr", SLOTS),
    ).toBe(key);
    expect(
      quoteKey(filled({ recipient: { ...filled().recipient, name: "Autre" } }), "fr", SLOTS),
    ).toBe(key);
  });
});

describe("R206: the quote of a phone order is the customer's", () => {
  it("sends customer_id, and another customer drops the quote", () => {
    expect(quoteRequest(filled(), "fr", SLOTS, CUSTOMER_ID)).toMatchObject({
      customer_id: CUSTOMER_ID,
    });
    expect(quoteRequest(filled(), "fr", SLOTS)).not.toHaveProperty("customer_id");
    expect(quoteKey(filled(), "fr", SLOTS, CUSTOMER_ID)).not.toBe(
      quoteKey(filled(), "fr", SLOTS, "other"),
    );
  });
});

describe("orderBody: the contract's OrderCreate for a phone order", () => {
  it("sends the customer_id, the looked-up phone as the sender's, the quote and its total, terms accepted", () => {
    expect(orderBody(filled(), QUOTE, CUSTOMER, "fr", SLOTS)).toEqual({
      quote_id: QUOTE_ID,
      accepted_total_millimes: 8330,
      customer_id: CUSTOMER_ID,
      sender: {
        name: "Yasmine B.",
        phone: "+21620123456",
        address: { text: "Avenue Habib Bourguiba", landmark: "Près du café", zone_id: ZONE_A },
        slot: { start_at: SLOTS[1]!.startUtc, end_at: SLOTS[1]!.endUtc },
      },
      recipient: {
        name: "Rim A.",
        phone: "+21650123112",
        address: { text: "Lac 2, immeuble Omega", landmark: "", zone_id: ZONE_B },
        instructions: "Sonner deux fois",
        sms_locale: "ar",
        save: false,
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 2000 }],
        content: "Documents",
        declared_value_millimes: null,
        fragile: false,
        packaging: false,
      },
      service: { code: "standard", slot: null },
      payment_mode: "cashPickup",
      freight_payer_accepted: false,
      terms_accepted: true,
    });
  });

  it("has no phone_check_id (staff bring no proof) and does not save the recipient in the customer's address book", () => {
    const body = orderBody(filled(), QUOTE, CUSTOMER, "fr", SLOTS)!;
    expect(body).not.toHaveProperty("phone_check_id");
    expect(body.recipient.save).toBe(false);
  });

  it("sends the delivery slot of a scheduled service, and the freight terms of cashDelivery", () => {
    const body = orderBody(
      filled({
        service: "scheduled",
        deliverySlotId: SLOTS[2]!.id,
        payment: "cashDelivery",
        freightQuoteId: QUOTE_ID,
      }),
      QUOTE,
      CUSTOMER,
      "fr",
      SLOTS,
    )!;
    expect(body.service).toEqual({
      code: "scheduled",
      slot: { start_at: SLOTS[2]!.startUtc, end_at: SLOTS[2]!.endUtc },
    });
    expect(body.freight_payer_accepted).toBe(true);
  });

  it("sends a COD amount per parcel for a merchant only, in millimes, and none when every amount is empty or 0", () => {
    const form = filled({ count: "2", weights: ["2", "1"], cod: ["45", ""] });
    const merchant = { ...CUSTOMER, kind: "merchant" as const };
    expect(orderBody(form, QUOTE, merchant, "fr", SLOTS)!.parcel.cod_millimes).toEqual([45000, 0]);
    expect(orderBody(form, QUOTE, CUSTOMER, "fr", SLOTS)!.parcel).not.toHaveProperty(
      "cod_millimes",
    );
    expect(
      orderBody(setCount(filled({ cod: ["0"] }), "1"), QUOTE, merchant, "fr", SLOTS)!.parcel,
    ).not.toHaveProperty("cod_millimes");
  });

  it("sends the declared value in millimes, and the freight terms only with cashDelivery", () => {
    const body = orderBody(
      filled({ declaredValue: "1 450,000", freightQuoteId: QUOTE_ID }),
      QUOTE,
      CUSTOMER,
      "fr",
      SLOTS,
    )!;
    expect(body.parcel.declared_value_millimes).toBe(1450000);
    // The box was ticked, then the payment changed to cash at pickup: the terms are not sent.
    expect(body.freight_payer_accepted).toBe(false);
  });

  it("is null while the form has a problem", () => {
    expect(orderBody(filled({ content: "" }), QUOTE, CUSTOMER, "fr", SLOTS)).toBeNull();
    expect(orderBody(filled({ termsAccepted: false }), QUOTE, CUSTOMER, "fr", SLOTS)).toBeNull();
  });
});

describe("nextAttempt: R202 a pending attempt keeps its key and its bytes", () => {
  it("makes a key for a first attempt and, while one is pending, returns it whatever the body now is", () => {
    let n = 0;
    const make = () => `key-${++n}`;
    const first = nextAttempt(null, '{"a":1}', make);
    expect(first).toEqual({ key: "key-1", body: '{"a":1}' });
    expect(nextAttempt(first, '{"a":1}', make)).toBe(first);
    // The order may exist on the server: a changed body must never get a new key (RV-39).
    expect(nextAttempt(first, '{"a":2}', make)).toBe(first);
    expect(n).toBe(1);
  });
});

describe("keepsKey: only an answer that proves nothing was written drops the key (R202, RV-39)", () => {
  it.each([
    [{ status: "unavailable" }, true],
    [{ status: "conflict" }, true],
    [{ status: "created", id: "x" }, false],
    [{ status: "refused", problems: { form: "invalid" } }, false],
    [{ status: "quoteExpired" }, false],
    [{ status: "customerNotFound" }, false],
    [{ status: "forbidden" }, false],
    [{ status: "unauthorized" }, false],
  ] as const)("%j keeps the key on a first send: %s", (answer, kept) => {
    expect(keepsKey(answer, false)).toBe(kept);
  });

  it.each(["forbidden", "unauthorized"] as const)(
    "B1': a %s answering a RETRY of a lost attempt keeps the key and the freeze",
    (status) => {
      expect(keepsKey({ status }, true)).toBe(true);
      expect(keepsKey({ status }, false)).toBe(false);
    },
  );

  it("is what placeOrder answers for a cut, a 5xx, a busy 409 and KEY_REUSED (kept), and for 400, 401, 403, 404, 410, 422 on a first send (dropped)", async () => {
    const body = orderBody(filled(), QUOTE, CUSTOMER, "fr", SLOTS)!;
    const run = async (status: number, fields: { name: string; reason: string }[] = []) =>
      keepsKey(await placeOrder(answering(status, refusal("X", fields)).client, body, "k"), false);
    expect(await run(500)).toBe(true);
    expect(await run(503)).toBe(true);
    expect(await run(409, [{ name: "request", reason: "busy" }])).toBe(true);
    expect(await run(409)).toBe(true);
    for (const status of [400, 401, 403, 404, 410, 422]) expect(await run(status)).toBe(false);
  });
});

describe("parseCount: Arabic-Indic digits count (S2)", () => {
  it("reads \u0662 as 2, and rejects 0, 11 and text", () => {
    expect(parseCount("\u0662")).toBe(2);
    expect(parseCount(" 3 ")).toBe(3);
    expect(parseCount("0")).toBeNull();
    expect(parseCount("11")).toBeNull();
    expect(parseCount("x")).toBeNull();
  });
});

describe("canCreateOrder (DR04)", () => {
  it.each([
    ["agent", true],
    ["operations", true],
    ["admin", true],
    ["logistics", false],
    ["customer_service", false],
    ["management", false],
    ["accountant", false],
    ["cashier", false],
  ] as const)("%s: %s", (role, expected) => {
    expect(canCreateOrder(role)).toBe(expected);
  });
});

describe("findCustomer: GET /v1/customers?phone=", () => {
  const ACCOUNT = {
    id: CUSTOMER_ID,
    kind: "merchant",
    name: "Boutique Yasmine",
    phone_verified: true,
  };

  it("sends the E.164 phone as the query and returns the account with the phone it looked up", async () => {
    const { client, seen } = answering(200, ACCOUNT);
    expect(await findCustomer(client, "20 123 456")).toEqual({
      status: "found",
      customer: {
        id: CUSTOMER_ID,
        kind: "merchant",
        name: "Boutique Yasmine",
        phoneVerified: true,
        phone: "+21620123456",
      },
    });
    expect(seen).toEqual([
      { line: "GET /v1/customers", search: "?phone=%2B21620123456", body: undefined, key: null },
    ]);
  });

  it("asks nothing for a number that is not a Tunisian phone", async () => {
    const { client, seen } = answering(200, ACCOUNT);
    expect(await findCustomer(client, "12")).toEqual({ status: "invalidPhone" });
    expect(seen).toEqual([]);
  });

  it.each([
    [404, "notFound"],
    [429, "limited"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [500, "unavailable"],
  ])("answers %i as %s", async (status, expected) => {
    const { client } = answering(status, refusal("X"));
    expect(await findCustomer(client, "20123456")).toEqual({ status: expected });
  });

  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("down");
      },
    });
    expect(await findCustomer(client, "20123456")).toEqual({ status: "unavailable" });
  });
});

describe("requestQuote: POST /v1/quotes", () => {
  const request = quoteRequest(filled(), "fr", SLOTS)!;
  const QUOTE_BODY = {
    id: QUOTE_ID,
    total_millimes: 8330,
    lines: [],
    expires_at: "2026-12-10T08:15:00Z",
  };

  it("returns the quote and sends the request as built", async () => {
    const { client, seen } = answering(201, QUOTE_BODY);
    const answer = await requestQuote(client, request);
    expect(answer).toMatchObject({ status: "ok", quote: { id: QUOTE_ID, total_millimes: 8330 } });
    expect(seen[0]).toMatchObject({ line: "POST /v1/quotes", body: request });
  });

  it("reads the 422 reasons: a side that is out of zone, an unpriced offer, too many or too heavy parcels", async () => {
    expect(
      await requestQuote(
        answering(422, refusal("RULE_REFUSED", [{ name: "arrival", reason: "outOfZone" }])).client,
        request,
      ),
    ).toEqual({ status: "zoneRefused", sides: { arrival: "outOfZone" } });
    expect(
      await requestQuote(
        answering(422, refusal("RULE_REFUSED", [{ name: "base", reason: "priceUnavailable" }]))
          .client,
        request,
      ),
    ).toEqual({ status: "priceUnavailable" });
    expect(
      await requestQuote(
        answering(422, refusal("RULE_REFUSED", [{ name: "parcels", reason: "tooManyParcels" }]))
          .client,
        request,
      ),
    ).toEqual({ status: "parcelsRefused" });
    expect(await requestQuote(answering(422, refusal("RULE_REFUSED")).client, request)).toEqual({
      status: "unavailable",
    });
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [429, "limited"],
    [500, "unavailable"],
  ])("answers %i as %s", async (status, expected) => {
    const { client } = answering(status, refusal("X"));
    expect(await requestQuote(client, request)).toEqual({ status: expected });
  });
});

describe("placeOrder: POST /v1/orders with the Idempotency-Key", () => {
  const body = orderBody(filled(), QUOTE, CUSTOMER, "fr", SLOTS)!;
  const ORDER_ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a77";

  it("returns the id of the order and sends the key", async () => {
    const { client, seen } = answering(201, { id: ORDER_ID });
    expect(await placeOrder(client, body, "key-1")).toEqual({ status: "created", id: ORDER_ID });
    expect(seen[0]).toMatchObject({ line: "POST /v1/orders", key: "key-1", body });
  });

  it("answers 410 as an expired price and 404 as a customer that is gone", async () => {
    expect(await placeOrder(answering(410, refusal("QUOTE_EXPIRED")).client, body, "k")).toEqual({
      status: "quoteExpired",
    });
    expect(await placeOrder(answering(404, refusal("NOT_FOUND")).client, body, "k")).toEqual({
      status: "customerNotFound",
    });
  });

  it("maps each 422 reason to the field it belongs to", async () => {
    const refuse = (name: string, reason: string) =>
      placeOrder(answering(422, refusal("RULE_REFUSED", [{ name, reason }])).client, body, "k");
    expect(await refuse("customer_id", "phoneNotVerified")).toEqual({
      status: "refused",
      problems: { customer: "phoneNotVerified" },
    });
    expect(await refuse("customer_id", "accountSuspended")).toEqual({
      status: "refused",
      problems: { customer: "accountSuspended" },
    });
    expect(await refuse("sender.phone", "phoneRequired")).toEqual({
      status: "refused",
      problems: { customer: "phoneRequired" },
    });
    expect(await refuse("payment_mode", "contractRequired")).toEqual({
      status: "refused",
      problems: { payment: "contractRequired" },
    });
    expect(await refuse("parcel.cod_millimes", "codMerchantOnly")).toEqual({
      status: "refused",
      problems: { cod: "codMerchantOnly" },
    });
    expect(await refuse("accepted_total_millimes", "quoteChanged")).toEqual({
      status: "refused",
      problems: { quote: "quoteChanged" },
    });
    expect(await refuse("sender.slot", "slotInvalid")).toEqual({
      status: "refused",
      problems: { senderSlot: "slotPast" },
    });
    expect(await refuse("service.slot", "slotInvalid")).toEqual({
      status: "refused",
      problems: { deliverySlot: "slotPast" },
    });
    expect(await refuse("payment_mode", "returnFeeDue")).toEqual({
      status: "refused",
      problems: { payment: "returnFeeDue" },
    });
    expect(await refuse("parcel.cod_millimes", "codAboveCeiling")).toEqual({
      status: "refused",
      problems: { cod: "codAboveCeiling" },
    });
    expect(await refuse("parcel.parcels", "tooManyParcels")).toEqual({
      status: "refused",
      problems: { parcels: "tooManyParcels" },
    });
    expect(await refuse("freight_payer_accepted", "freightPayerRequired")).toEqual({
      status: "refused",
      problems: { freight: "freightPayerRequired" },
    });
    expect(await refuse("quote_id", "addressMismatch")).toEqual({
      status: "refused",
      problems: { quote: "quoteChanged" },
    });
    expect(await refuse("whatever", "somethingNew")).toEqual({
      status: "refused",
      problems: { form: "invalid" },
    });
  });

  it("a 400, or a 422 with no field, is the request refused as it is", async () => {
    expect(
      await placeOrder(answering(400, refusal("VALIDATION_FAILED")).client, body, "k"),
    ).toEqual({
      status: "refused",
      problems: { form: "invalid" },
    });
    expect(await placeOrder(answering(422, refusal("RULE_REFUSED")).client, body, "k")).toEqual({
      status: "refused",
      problems: { form: "invalid" },
    });
  });

  it("a busy 409 is a retry like a 5xx; any other 409 is the key used for another body", async () => {
    expect(
      await placeOrder(
        answering(409, refusal("STATE_CONFLICT", [{ name: "request", reason: "busy" }])).client,
        body,
        "k",
      ),
    ).toEqual({ status: "unavailable" });
    expect(
      await placeOrder(answering(409, refusal("IDEMPOTENCY_KEY_REUSED")).client, body, "k"),
    ).toEqual({ status: "conflict" });
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("answers %i as %s", async (status, expected) => {
    expect(await placeOrder(answering(status, refusal("X")).client, body, "k")).toEqual({
      status: expected,
    });
  });

  it("a timeout is unavailable", async () => {
    // Node follows an abort through weak references: the request is kept so that it is not collected while it waits.
    const waiting: Request[] = [];
    const client = createApiClient({
      baseUrl: "http://localhost",
      timeoutMs: 20,
      fetch: (request) =>
        new Promise((_resolve, reject) => {
          waiting.push(request);
          request.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect(await placeOrder(client, body, "k")).toEqual({ status: "unavailable" });
  });
});

describe("zoneOptions: the délégations in the language of the page", () => {
  const zones = [
    {
      id: ZONE_B,
      name: "Lac 2",
      name_ar: "البحيرة 2",
      name_en: "Lac 2",
      governorate: "Tunis",
      governorate_ar: "تونس",
      governorate_en: "Tunis",
    },
    {
      id: ZONE_A,
      name: "Bardo",
      name_ar: "باردو",
      name_en: "Bardo",
      governorate: "Tunis",
      governorate_ar: "تونس",
      governorate_en: "Tunis",
    },
  ];
  it("sorts by label and names the governorate", () => {
    const join = (name: string, governorate: string) => `${name}, ${governorate}`;
    expect(zoneOptions(zones, "fr", join)).toEqual([
      { id: ZONE_A, label: "Bardo, Tunis" },
      { id: ZONE_B, label: "Lac 2, Tunis" },
    ]);
    // The separator comes from the catalog (the Arabic comma in ar), not from the code.
    expect(zoneOptions(zones, "ar", (n, g) => `${n}\u060c ${g}`).map((o) => o.label)).toContain(
      "باردو\u060c تونس",
    );
  });
});

describe("fetchCatalog: GET /v1/services", () => {
  it("returns the catalog, and reads a failure as the screen does", async () => {
    const catalog = {
      offers: [],
      parcel_types: [],
      forbidden_objects: null,
      extras: [],
      zones: [],
    };
    expect(await fetchCatalog(answering(200, catalog).client)).toEqual({ status: "ok", catalog });
    const asked = answering(200, catalog);
    await fetchCatalog(asked.client, "c-1");
    expect(asked.seen.at(-1)?.search).toBe("?customer_id=c-1");
    expect(await fetchCatalog(answering(500, refusal("X")).client)).toEqual({
      status: "unavailable",
    });
    expect(await fetchCatalog(answering(401, refusal("X")).client)).toEqual({
      status: "unauthorized",
    });
  });
});

describe("CMD-10 the promo code of a phone order", () => {
  it("is sent with every quote once applied, and only then", () => {
    expect(quoteRequest(filled(), "fr", SLOTS)).not.toHaveProperty("promo_code");
    const withCode = filled({ promoCode: "BIENVENUE" });
    expect(quoteRequest(withCode, "fr", SLOTS)).toMatchObject({ promo_code: "BIENVENUE" });
    expect(quoteKey(withCode, "fr", SLOTS)).not.toBe(quoteKey(filled(), "fr", SLOTS));
  });
  it("reads the refusal of the quote and of the order", async () => {
    const fields = [{ name: "promo_code", reason: "promoInvalid" }];
    const request = quoteRequest(filled({ promoCode: "NOPE" }), "fr", SLOTS)!;
    expect(
      await requestQuote(answering(422, refusal("RULE_REFUSED", fields)).client, request),
    ).toEqual({ status: "promoInvalid" });
    const body = orderBody(
      filled(),
      { id: QUOTE_ID, total_millimes: 8330 },
      { id: CUSTOMER_ID, kind: "customer", name: "Amel B.", phone: "+21620123456" },
      "fr",
      SLOTS,
    )!;
    expect(
      await placeOrder(answering(422, refusal("RULE_REFUSED", fields)).client, body, "k"),
    ).toEqual({ status: "refused", problems: { quote: "promoInvalid" } });
  });
});

describe("FE-03 a parcel above the weight limit of its type", () => {
  const answering = (fields: { name: string; reason: string }[]) =>
    createApiClient({
      baseUrl: "http://api.test",
      fetch: async () =>
        Response.json(
          { error: { code: "RULE_REFUSED", message: "", fields, trace_id: "t" } },
          { status: 422 },
        ),
    });

  it("says which parcels of a quote are too heavy, not that there are too many", async () => {
    const client = answering([{ name: "parcels.1.weight_g", reason: "tooHeavy" }]);
    expect(await requestQuote(client, {} as never)).toEqual({ status: "tooHeavy", parcels: [1] });
  });
});

describe("BO-04 R102 sendCallerCode: POST /v1/customer-phone-checks", () => {
  const send = (status: number, body?: unknown) =>
    sendCallerCode(answering(status, body).client, "+21620123456", "ar");
  const on = (reason: string) => refusal("RULE_REFUSED", [{ name: "phone", reason }]);

  it("sends the phone and the language of the SMS, and says when another code may go", async () => {
    const { client, seen } = answering(202, {
      expires_at: "2026-12-10T08:10:00Z",
      resend_at: "2026-12-10T08:01:00Z",
    });
    expect(await sendCallerCode(client, "+21620123456", "ar")).toEqual({
      status: "sent",
      resendAt: "2026-12-10T08:01:00Z",
    });
    expect(seen).toEqual([
      {
        line: "POST /v1/customer-phone-checks",
        search: "",
        body: { phone: "+21620123456", locale: "ar" },
        key: null,
      },
    ]);
  });

  it("reads each refusal", async () => {
    expect(await send(422, on("phoneVerified"))).toEqual({ status: "phoneVerified" });
    expect(await send(422, on("phoneTaken"))).toEqual({ status: "phoneTaken" });
    expect(await send(401)).toEqual({ status: "unauthorized" });
    expect(await send(403)).toEqual({ status: "forbidden" });
    expect(await send(500)).toEqual({ status: "unavailable" });
  });

  it("a 429 carries the wait of Retry-After, a minute when it has none", async () => {
    const wait = async (headers?: Record<string, string>) =>
      sendCallerCode(
        createApiClient({
          baseUrl: "http://localhost",
          fetch: async () =>
            new Response(JSON.stringify(refusal("TOO_MANY_ATTEMPTS")), {
              status: 429,
              headers: { "content-type": "application/json", ...headers },
            }),
        }),
        "+21620123456",
        "fr",
      );
    expect(await wait({ "Retry-After": "120" })).toEqual({ status: "limited", seconds: 120 });
    expect(await wait()).toEqual({ status: "limited", seconds: 60 });
  });

  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("cut");
      },
    });
    expect(await sendCallerCode(client, "+21620123456", "fr")).toEqual({ status: "unavailable" });
    expect(await verifyCallerCode(client, "+21620123456", "fr", "123456")).toEqual({
      status: "unavailable",
    });
  });
});

describe("BO-04 R102 verifyCallerCode: POST /v1/customer-phone-checks/verify", () => {
  const verify = (status: number, body?: unknown) =>
    verifyCallerCode(answering(status, body).client, "+21620123456", "en", "123456");
  const on = (name: string, reason: string, details?: Record<string, number>) =>
    refusal("RULE_REFUSED", [{ name, reason, ...(details ? { details } : {}) }]);

  it("sends the code and returns the account with the verified phone", async () => {
    const { client, seen } = answering(200, {
      id: CUSTOMER_ID,
      kind: "customer",
      name: "",
      phone_verified: true,
    });
    expect(await verifyCallerCode(client, "+21620123456", "en", "123456")).toEqual({
      status: "found",
      customer: {
        id: CUSTOMER_ID,
        kind: "customer",
        name: "",
        phoneVerified: true,
        phone: "+21620123456",
      },
    });
    expect(seen).toEqual([
      {
        line: "POST /v1/customer-phone-checks/verify",
        search: "",
        body: { phone: "+21620123456", locale: "en", code: "123456" },
        key: null,
      },
    ]);
  });

  it("reads each refusal", async () => {
    expect(await verify(422, on("code", "wrong", { attempts_left: 2 }))).toEqual({
      status: "wrong",
      attemptsLeft: 2,
    });
    expect(await verify(422, on("code", "expired"))).toEqual({ status: "expired" });
    expect(await verify(422, on("code", "noCode"))).toEqual({ status: "expired" });
    expect(await verify(422, on("phone", "phoneTaken"))).toEqual({ status: "phoneTaken" });
    expect(await verify(429, refusal("TOO_MANY_ATTEMPTS"))).toEqual({
      status: "limited",
      seconds: 60,
    });
    expect(await verify(401)).toEqual({ status: "unauthorized" });
    expect(await verify(403)).toEqual({ status: "forbidden" });
    expect(await verify(502)).toEqual({ status: "unavailable" });
  });
});

describe("CMD-02 D8: the pin of an address (R201)", () => {
  const withPins = (departure: ReturnType<typeof located>, arrival = filled().recipient.address) =>
    filled({
      sender: { ...filled().sender, address: departure },
      recipient: { ...filled().recipient, address: arrival },
    });
  const pinned = withPins(located("Avenue Habib Bourguiba", ZONE_A, PIN_A));

  it("sends the pin and no zone_id, in the quote and in the order", () => {
    const departure = { text: "Avenue Habib Bourguiba", landmark: "Près du café", pin: PIN_A };
    expect(quoteRequest(pinned, "fr", SLOTS)!.departure).toEqual(departure);
    expect(orderBody(pinned, QUOTE, CUSTOMER, "fr", SLOTS)!.sender.address).toEqual(departure);
    expect(quoteRequest(pinned, "fr", SLOTS)!.arrival).toEqual({
      text: "Lac 2, immeuble Omega",
      landmark: "",
      zone_id: ZONE_B,
    });
  });

  it("asks for no délégation when there is a pin, and for one when there is neither", () => {
    const ctx = { kind: "customer" as const, locale: "fr" as const, slots: SLOTS };
    const noZone = withPins(located("Avenue", undefined, PIN_A), located("Lac 2"));
    expect(problems(noZone, ctx)).toEqual({ recipientZone: "required" });
    expect(quoteRequest(noZone, "fr", SLOTS)).toBeNull();
    const only = withPins(located("Avenue", undefined, PIN_A));
    expect(quoteRequest(only, "fr", SLOTS)!.departure).toEqual({
      text: "Avenue",
      landmark: "Près du café",
      pin: PIN_A,
    });
  });

  it("changes the key when a pin is placed, moved or removed", () => {
    const key = (form: PhoneOrderForm) => quoteKey(form, "fr", SLOTS);
    const moved = withPins(located("Avenue Habib Bourguiba", ZONE_A, PIN_B));
    expect(key(pinned)).not.toBe(key(filled()));
    expect(key(moved)).not.toBe(key(pinned));
  });

  it("keeps the key when the zone check of a pin fills the délégation", () => {
    const unchecked = withPins(located("Avenue Habib Bourguiba", undefined, PIN_A));
    expect(quoteKey(unchecked, "fr", SLOTS)).toBe(quoteKey(pinned, "fr", SLOTS));
  });
});

describe("D8 codeReason: when the caller is told the recipient gives a code at handover (R401)", () => {
  const quoted = (threshold: number | null) => ({ code_value_threshold_millimes: threshold });
  const reason = (
    over: Partial<PhoneOrderForm>,
    threshold: number | null,
    kind: "customer" | "merchant" = "customer",
  ) => codeReason(filled(over), kind, quoted(threshold), "fr");

  it("says it for a declared value strictly above the quote's threshold only", () => {
    expect(reason({ declaredValue: "100" }, 100_000)).toBeNull();
    expect(reason({ declaredValue: "100,001" }, 100_000)).toEqual({
      kind: "value",
      thresholdMillimes: 100_000,
    });
    expect(reason({ declaredValue: "900" }, null)).toBeNull();
    expect(reason({ declaredValue: "" }, 0)).toBeNull();
  });

  it("says it for a merchant's parcel with an amount to collect, before the value", () => {
    const cod = { cod: ["45"], declaredValue: "500" };
    expect(reason(cod, 100_000, "merchant")).toEqual({ kind: "cod" });
    expect(reason({ cod: ["0"] }, null, "merchant")).toBeNull();
    expect(reason({ cod: ["45"] }, null)).toBeNull();
    expect(reason({ count: "2", weights: ["1", "1"], cod: ["", "5"] }, null, "merchant")).toEqual({
      kind: "cod",
    });
    // An amount typed for a parcel that is not sent does not count.
    expect(reason({ count: "1", cod: ["", "5"] }, null, "merchant")).toBeNull();
  });
});
