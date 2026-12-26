import { describe, expect, it, vi } from "vitest";
import type { components } from "@fastgo/contract";
import type { QuoteAsk } from "../data/ports";
import { setSession, signOut, type Session } from "../data/session";
import { useMemoryStorage } from "../storage";
import { createApiClient } from "./client";
import { lowestFromPrice } from "../order/quotes";
import { createApiPricing } from "./pricing";

type Catalog = components["schemas"]["ServiceCatalog"];
type Quote = components["schemas"]["Quote"];

const T0 = Date.parse("2026-11-04T08:30:00Z");
const DEPARTURE = "11111111-1111-4111-8111-111111111111";
const ARRIVAL = "22222222-2222-4222-8222-222222222222";

const catalog = (over: Partial<Catalog> = {}): Catalog => ({
  offers: [
    {
      code: "express",
      from_price_millimes: 15_000,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
    {
      code: "standard",
      from_price_millimes: 10_000,
      packaging_price_millimes: 2_000,
      cutoff_time: null,
    },
  ],
  parcel_types: [{ code: "small", max_weight_g: 5_000, max_side_cm: null }],
  forbidden_objects: { fr: "Armes", ar: "أسلحة", en: "Weapons" },
  extras: [
    { code: "fragile", fee_millimes: null },
    { code: "declaredValue", fee_millimes: null },
    { code: "retry", fee_millimes: 0 },
    { code: "return", fee_millimes: 5_000 },
    { code: "failedPickup", fee_millimes: 5_200 },
  ],
  terms: {
    quote_validity_minutes: 20,
    claim_report_delay_hours: 72,
    claim_answer_hours: 24,
    promise_express_hours: 6,
    promise_standard_days: 3,
  },
  zones: [
    {
      id: DEPARTURE,
      name: "Ariana Ville",
      name_ar: "أريانة المدينة",
      name_en: "Ariana Ville",
      governorate: "Ariana",
      governorate_ar: "أريانة",
      governorate_en: "Ariana",
    },
  ],
  ...over,
});

/** The server's clock is a day ahead of the device's: only the validity length may be used. */
const quote: Quote = {
  id: "33333333-3333-4333-8333-333333333333",
  service: "standard",
  parcel_type: "small",
  departure: { zone_id: DEPARTURE, zone_name: "Ariana Ville" },
  arrival: { zone_id: ARRIVAL, zone_name: "La Marsa" },
  parcels: [{ weight_g: 2000 }],
  packaging: false,
  fragile: false,
  lines: [
    { kind: "base", unit_millimes: 10_000, count: 1, millimes: 10_000 },
    { kind: "distance", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "weight", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "options", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "packaging", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "surcharge", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "discount", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "vat", unit_millimes: null, count: 1, millimes: null },
    { kind: "stamp", unit_millimes: null, count: 1, millimes: null },
  ],
  total_millimes: 10_000,
  tax_basis: null,
  amount_ht_millimes: null,
  amount_ttc_millimes: null,
  departure_pinned: false,
  arrival_pinned: false,
  surcharges: [],
  surcharge: null,
  announced_fees: {
    retry_fee_millimes: 0,
    return_fee_millimes: 6_000,
    travel_fee_millimes: 7_000,
  },
  code_value_threshold_millimes: 40_000,
  quoted_at: "2026-11-05T09:00:00.000Z",
  expires_at: "2026-11-05T09:15:00.000Z",
};

const address = (text: string, zoneId: string | undefined) => ({
  text,
  landmark: "",
  confirmed: true,
  pin: null,
  zone: { status: "in-zone" as const, services: ["standard" as const], zone: zoneId ?? "" },
  zoneId,
});

const ask: QuoteAsk = {
  input: {
    service: "standard",
    parcelType: "small",
    parcels: [{ weightG: 2000 }],
    fragile: false,
    packaging: false,
    zone: ARRIVAL,
    from: "1 rue A",
    to: "2 rue B",
  },
  departure: address("1 rue A", DEPARTURE),
  arrival: address("2 rue B", ARRIVAL),
  declaredValueMillimes: 48_500,
  pickupStartAt: "2026-11-05T21:00:00.000Z",
};

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const refused = (...fields: { name: string; reason: string }[]) =>
  json(422, { error: { code: "RULE_REFUSED", message: "x", fields, trace_id: "t" } });

function setup(respond: (request: Request) => Response | Promise<Response>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const text = await request.clone().text();
    calls.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: text ? JSON.parse(text) : null,
    });
    return respond(request);
  });
  const port = createApiPricing(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { port, calls };
}

describe("api pricing: the catalog (GH-158)", () => {
  it("is read once, also when two screens ask together", async () => {
    const { port, calls } = setup(() => json(200, catalog()));
    const [a, b] = await Promise.all([port.loadCatalog(), port.loadCatalog()]);
    await port.loadCatalog();
    expect(calls.map((c) => c.path)).toEqual(["/v1/services"]);
    expect(a).toEqual(b);
    expect(a).toEqual({
      offers: [
        { code: "express", fromMillimes: 15_000, packagingMillimes: null, cutoffTime: null },
        { code: "standard", fromMillimes: 10_000, packagingMillimes: 2_000, cutoffTime: null },
      ],
      parcelTypes: [{ code: "small", maxWeightG: 5_000, maxSideCm: null }],
      forbiddenObjects: { fr: "Armes", ar: "أسلحة", en: "Weapons" },
      declaredValueFeeMillimes: null,
      fragileFeeMillimes: null,
      retryFeeMillimes: 0,
      returnFeeMillimes: 5_000,
      failedPickupFeeMillimes: 5_200,
      terms: {
        quoteValidityMinutes: 20,
        claimReportDelayHours: 72,
        claimAnswerHours: 24,
        promiseExpressHours: 6,
        promiseStandardDays: 3,
      },
      zones: [
        {
          id: DEPARTURE,
          name: "Ariana Ville",
          nameAr: "أريانة المدينة",
          nameEn: "Ariana Ville",
          governorate: "Ariana",
        },
      ],
    });
  });

  it("FE-02: an API that does not send the delivery times yet gives null, never a wrong number", async () => {
    const answer = catalog() as { terms: Record<string, unknown> };
    delete answer.terms.promise_express_hours;
    delete answer.terms.promise_standard_days;
    const { port } = setup(() => json(200, answer));
    const read = await port.loadCatalog();
    expect(read?.terms.promiseExpressHours).toBeNull();
    expect(read?.terms.promiseStandardDays).toBeNull();
    expect(read?.terms.quoteValidityMinutes).toBe(20);
  });

  it.each([
    ["a 500", () => json(500, {})],
    ["a cut", () => Promise.reject(new TypeError("network"))],
  ])("%s is not kept: the next call reads again", async (_name, fail) => {
    let attempt = 0;
    const { port, calls } = setup(() => (attempt++ === 0 ? fail() : json(200, catalog())));
    expect(await port.loadCatalog()).toBeNull();
    expect(await port.loadCatalog()).not.toBeNull();
    expect(calls).toHaveLength(2);
  });

  // ADM2 (R206): the grid depends on who is signed in.
  it("is read again after a merchant signs in, and after they sign out", async () => {
    useMemoryStorage();
    const merchant: Session = {
      accountId: "company-1",
      userId: "user-1",
      role: "admin",
      kind: "merchant",
      contract: "validated",
      phoneVerified: true,
      maskedPhone: "",
    };
    const { port, calls } = setup(() => json(200, catalog()));
    await port.loadCatalog();
    setSession(merchant);
    await port.loadCatalog();
    await port.loadCatalog();
    expect(calls).toHaveLength(2);
    signOut();
    await port.loadCatalog();
    expect(calls).toHaveLength(3);
  });

  it("forgetCatalog makes the next call read again", async () => {
    const { port, calls } = setup(() => json(200, catalog()));
    await port.loadCatalog();
    port.forgetCatalog();
    await port.loadCatalog();
    expect(calls).toHaveLength(2);
  });

  it("B3: the packaging price comes from the catalog and nothing throws before it is read", async () => {
    const { port } = setup(() => json(200, catalog()));
    // Not read yet: no price is known, so none is offered.
    expect(port.packagingPriced("standard", "small")).toBe(false);
    await port.loadCatalog();
    expect(port.packagingPriced("standard", "small")).toBe(true);
    expect(port.packagingPriced("express", "small")).toBe(false);
    expect(port.packagingPriced("scheduled", "small")).toBe(false);
  });

  it("'from' is the lowest price the catalog gives, and nothing when it gives none", async () => {
    const { port } = setup(() => json(200, catalog()));
    const read = await port.loadCatalog();
    if (!read) throw new Error("catalog");
    expect(lowestFromPrice(read)).toBe(10_000);
    const none = {
      ...read,
      offers: read.offers.map((offer) => ({ ...offer, fromMillimes: null })),
    };
    expect(lowestFromPrice(none)).toBeNull();
    expect(lowestFromPrice({ ...read, offers: [] })).toBeNull();
  });
});

describe("api pricing: zone check", () => {
  it("sends the picked délégation and gives its services", async () => {
    const { port, calls } = setup(() =>
      json(200, {
        status: "in_zone",
        zone_id: ARRIVAL,
        zone_name: "La Marsa",
        services: ["express", "standard"],
        reason: null,
      }),
    );
    expect(await port.checkZone({ text: "2 rue B", pin: null, zoneId: ARRIVAL })).toEqual({
      status: "in-zone",
      services: ["express", "standard"],
      zone: ARRIVAL,
    });
    expect(calls).toEqual([
      { method: "POST", path: "/v1/zone-checks", body: { zone_id: ARRIVAL } },
    ]);
  });

  it("out of zone is an answer", async () => {
    const { port } = setup(() =>
      json(200, {
        status: "out_of_zone",
        zone_id: null,
        zone_name: null,
        services: [],
        reason: "outOfZone",
      }),
    );
    expect(await port.checkZone({ text: "x", pin: null, zoneId: ARRIVAL })).toEqual({
      status: "out-of-zone",
    });
  });

  it("checks a pin, and not the délégation next to it", async () => {
    const { port, calls } = setup(() => json(429, {}));
    const pin = { x: 10.1, y: 36.8 };
    await port.checkZone({ text: "", pin, zoneId: ARRIVAL });
    expect(calls).toEqual([{ method: "POST", path: "/v1/zone-checks", body: { pin } }]);
  });

  it("without a délégation or a pin nothing is asked", async () => {
    const { port, calls } = setup(() => json(200, {}));
    expect(await port.checkZone({ text: "2 rue B", pin: null })).toEqual({ status: "unknown" });
    expect(calls).toHaveLength(0);
  });

  it("a 429 is 'limited': the visitor is told to wait", async () => {
    const { port } = setup(() => json(429, {}));
    expect(await port.checkZone({ text: "x", pin: null, zoneId: ARRIVAL })).toEqual({
      status: "limited",
    });
  });

  it.each([500, 503])("a %i is 'unavailable', never out of zone", async (status) => {
    const { port } = setup(() => json(status, {}));
    expect(await port.checkZone({ text: "x", pin: null, zoneId: ARRIVAL })).toEqual({
      status: "unavailable",
    });
  });
});

describe("api pricing: quote", () => {
  it("sends the picked délégations and no pin, and keeps the API's amounts", async () => {
    const { port, calls } = setup(() => json(201, quote));
    const answer = await port.quote(ask, T0);
    expect(calls[0]?.body).toEqual({
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 2000 }],
      packaging: false,
      fragile: false,
      declared_value_millimes: 48_500,
      departure: { text: "1 rue A", landmark: "", zone_id: DEPARTURE },
      arrival: { text: "2 rue B", landmark: "", zone_id: ARRIVAL },
      // R207: the pickup slot the customer chose decides the night surcharge.
      pickup_start_at: "2026-11-05T21:00:00.000Z",
    });
    if (answer.status !== "ok") throw new Error(answer.status);
    expect(answer.quote.id).toBe(quote.id);
    expect(answer.quote.totalMillimes).toBe(10_000);
    expect(answer.quote.input).toEqual(ask.input);
    expect(answer.quote.lines.base).toEqual({
      unitMillimes: 10_000,
      count: 1,
      totalMillimes: 10_000,
    });
    // A line with no amount is absent, never 0.
    expect(answer.quote.lines).not.toHaveProperty("vat");
    expect(answer.quote.lines).not.toHaveProperty("stamp");
    expect(answer.quote.api).toEqual({
      departureZoneId: DEPARTURE,
      departureZoneName: "Ariana Ville",
      arrivalZoneId: ARRIVAL,
      arrivalZoneName: "La Marsa",
      declaredValueMillimes: 48_500,
      pickupStartAt: "2026-11-05T21:00:00.000Z",
      unpricedLines: ["vat", "stamp"],
      taxBasis: null,
      // R504, R505: the fees this quote announces, not the catalog's.
      announcedFees: {
        retryFeeMillimes: 0,
        returnFeeMillimes: 6_000,
        travelFeeMillimes: 7_000,
      },
      codeValueThresholdMillimes: 40_000,
    });
    expect(answer.quote.surcharges).toEqual([]);
  });

  it("T38: keeps every surcharge of the quote with its amount and ceiling (R207)", async () => {
    const surcharges = [
      { code: "night", millimes: 700, ceiling_millimes: 900 },
      { code: "demand", millimes: 800, ceiling_millimes: 1_000 },
    ];
    const { port } = setup(() => json(201, { ...quote, surcharges }));
    const answer = await port.quote(ask, T0);
    if (answer.status !== "ok") throw new Error(answer.status);
    expect(answer.quote.surcharges).toEqual([
      { code: "night", amountMillimes: 700, ceilingMillimes: 900 },
      { code: "demand", amountMillimes: 800, ceilingMillimes: 1_000 },
    ]);
  });

  it("expires after the API's validity counted on this device's clock", async () => {
    const { port } = setup(() => json(201, quote));
    const answer = await port.quote(ask, T0);
    if (answer.status !== "ok") throw new Error(answer.status);
    expect(answer.quote.quotedAt).toBe(new Date(T0).toISOString());
    expect(answer.quote.expiresAt).toBe(new Date(T0 + 15 * 60_000).toISOString());
  });

  it("sends the pin and no zone_id when there is one, never both", async () => {
    const { port, calls } = setup(() => json(201, quote));
    const pin = { x: 10.1, y: 36.8 };
    await port.quote({ ...ask, departure: { ...ask.departure, pin } }, T0);
    expect(calls[0]?.body).toMatchObject({ departure: { pin } });
    expect(calls[0]?.body).not.toHaveProperty("departure.zone_id");
    expect(calls[0]?.body).not.toHaveProperty("arrival.pin");
  });

  it("keeps the pins the quote was asked with", async () => {
    const { port } = setup(() => json(201, quote));
    const pin = { x: 10.1, y: 36.8 };
    const answer = await port.quote({ ...ask, departure: { ...ask.departure, pin } }, T0);
    if (answer.status !== "ok") throw new Error("expected a quote");
    expect(answer.quote.api?.departurePin).toEqual(pin);
    expect(answer.quote.api?.arrivalPin).toBeUndefined();
  });

  it("names the refused side of each address", async () => {
    const { port } = setup(() =>
      refused(
        { name: "departure", reason: "addressUnconfirmed" },
        { name: "arrival", reason: "outOfZone" },
      ),
    );
    expect(await port.quote(ask, T0)).toEqual({
      status: "zoneRefused",
      sides: { departure: "addressUnconfirmed", arrival: "outOfZone" },
    });
  });

  it.each(["service", "fragile", "packaging", "surcharge"])(
    "priceUnavailable on %s names the field",
    async (name) => {
      const { port } = setup(() => refused({ name, reason: "priceUnavailable" }));
      expect(await port.quote(ask, T0)).toEqual({ status: "priceUnavailable", fields: [name] });
    },
  );

  it.each([
    ["parcels", "tooManyParcels"],
    ["parcels.0.weight_g", "tooHeavy"],
  ])("%s %s refuses the parcels", async (name, reason) => {
    const { port } = setup(() => refused({ name, reason }));
    expect(await port.quote(ask, T0)).toEqual({ status: "parcelsRefused", reason });
  });

  it.each([
    ["a 400", () => json(400, {})],
    ["a 500", () => json(500, {})],
    ["an unknown reason", () => refused({ name: "x", reason: "newReason" })],
    ["a cut", () => Promise.reject(new TypeError("network"))],
  ])("%s is 'unavailable': no amount", async (_name, respond) => {
    const { port } = setup(respond);
    expect(await port.quote(ask, T0)).toEqual({ status: "unavailable" });
  });

  it("FE-10 a 429 of an ask without a promo code is 'limited'", async () => {
    const { port } = setup(() => json(429, {}));
    expect(await port.quote(ask, T0)).toEqual({ status: "limited" });
    expect(await port.quote({ ...ask, promoCode: "ETE" }, T0)).toEqual({ status: "promoLimited" });
  });
});

describe("FE-10 api pricing: the outlines of the map", () => {
  const item = {
    id: DEPARTURE,
    name: "Ariana Ville",
    name_ar: "أريانة المدينة",
    name_en: "Ariana Ville",
    governorate: "Ariana",
    governorate_ar: "أريانة",
    governorate_en: "Ariana",
    outline: null,
  };

  it("FE-10 reads them once and keeps a good answer", async () => {
    const { port, calls } = setup(() => json(200, { items: [item] }));
    const [a, b] = await Promise.all([port.loadOutlines(), port.loadOutlines()]);
    expect(await port.loadOutlines()).toEqual(a);
    expect(a).toEqual(b);
    expect(calls.map((c) => c.path)).toEqual(["/v1/zone-outlines"]);
    expect(a).toEqual([
      {
        id: DEPARTURE,
        name: "Ariana Ville",
        nameAr: "أريانة المدينة",
        nameEn: "Ariana Ville",
        governorate: "Ariana",
        governorateAr: "أريانة",
        governorateEn: "Ariana",
        outline: null,
      },
    ]);
  });

  it.each([
    ["a 429", () => json(429, {})],
    ["a 500", () => json(500, {})],
    ["a cut", () => Promise.reject(new TypeError("network"))],
  ])("FE-10 %s is null and is not kept", async (_name, fail) => {
    let attempt = 0;
    const { port, calls } = setup(() => (attempt++ === 0 ? fail() : json(200, { items: [item] })));
    expect(await port.loadOutlines()).toBeNull();
    expect(await port.loadOutlines()).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
});

describe("CMD-02: the address search adapter", () => {
  const found = {
    name: "نهج روما",
    area: "",
    text: "12 نهج روما",
    pin: { x: 10.1805, y: 36.7988 },
    zone_id: null,
  };

  function port(answer: (request: Request) => Promise<Response>) {
    const requests: Request[] = [];
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: (request) => {
        requests.push(request);
        return answer(request);
      },
    });
    return { requests, pricing: createApiPricing(client) };
  }
  const json = (status: number, body: unknown) => async () => Response.json(body, { status });
  const ask = (pricing: ReturnType<typeof port>["pricing"]) =>
    pricing.searchAddresses("12 rue de Rome", new AbortController().signal);

  it("CMD-02: posts the text in the body, never cached, and maps the places", async () => {
    const { requests, pricing } = port(json(200, { available: true, suggestions: [found] }));
    await expect(ask(pricing)).resolves.toEqual({
      status: "ok",
      suggestions: [{ name: found.name, area: "", text: found.text, pin: found.pin, zoneId: null }],
    });
    const request = requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("http://api.test/v1/address-searches");
    expect(request.cache).toBe("no-store");
    await expect(request.clone().json()).resolves.toEqual({ text: "12 rue de Rome" });
  });

  it("CMD-02: off, refused, broken or cut is unavailable, never a throw", async () => {
    for (const answer of [
      json(200, { available: false, suggestions: [] }),
      json(200, null),
      json(429, {}),
      json(500, {}),
      async () => {
        throw new Error("cut");
      },
    ]) {
      await expect(ask(port(answer).pricing)).resolves.toEqual({ status: "unavailable" });
    }
  });

  it("CMD-02: an abort of the caller cuts the request", async () => {
    let cut = false;
    const { pricing } = port(
      (request) =>
        new Promise((_, reject) => {
          request.signal.addEventListener("abort", () => {
            cut = true;
            reject(new Error("aborted"));
          });
        }),
    );
    const controller = new AbortController();
    const answer = pricing.searchAddresses("12 rue de Rome", controller.signal);
    await new Promise((done) => setTimeout(done, 0));
    controller.abort();
    await expect(answer).resolves.toEqual({ status: "unavailable" });
    expect(cut).toBe(true);
  });
});
