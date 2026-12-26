import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "@fastgo/contract";

type ApiCatalog = components["schemas"]["ServiceCatalog"];

import { MOCK_TERMS } from "./mock-rules";

const API = "auth,orders,pricing";

/** Alphabetical, as the API sorts, with no "scheduled": it has no base price. */
const body: ApiCatalog = {
  offers: [
    {
      code: "express",
      from_price_millimes: 15_000,
      packaging_price_millimes: null,
      cutoff_time: "14:00",
    },
    {
      code: "standard",
      from_price_millimes: null,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
  ],
  parcel_types: [{ code: "small", max_weight_g: 5_000, max_side_cm: 40 }],
  forbidden_objects: { fr: "Armes", ar: "أسلحة", en: "Weapons" },
  extras: [
    { code: "fragile", fee_millimes: null },
    { code: "return", fee_millimes: 5_300 },
    { code: "failedPickup", fee_millimes: 5_400 },
  ],
  terms: {
    quote_validity_minutes: 20,
    claim_report_delay_hours: 72,
    claim_answer_hours: 24,
    promise_express_hours: 6,
    promise_standard_days: 3,
  },
  zones: [],
};

const ok = () =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** A new module each time: the 60 s memory starts empty. */
async function reader() {
  vi.resetModules();
  return (await import("./public-catalog")).readPublicCatalog;
}

beforeEach(() => {
  vi.stubEnv("API_ORIGIN", "http://api.test");
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("GH-164 the catalog of the public pages", () => {
  it("lists the three offers in our order, keeps null and marks the unlisted one", async () => {
    const read = await reader();
    const { catalog, unavailable } = await read({
      locale: "fr",
      flag: API,
      fetch: async () => ok(),
    });
    expect(unavailable).toBe(false);
    expect(catalog.offers).toEqual([
      { code: "express", listed: true, fromPriceMillimes: 15_000, cutoffTime: "14:00" },
      { code: "standard", listed: true, fromPriceMillimes: null, cutoffTime: null },
      { code: "scheduled", listed: false, fromPriceMillimes: null, cutoffTime: null },
    ]);
    expect(catalog.parcelTypes).toEqual([
      { code: "document", maxWeightG: null, maxSideCm: null },
      { code: "small", maxWeightG: 5_000, maxSideCm: 40 },
      { code: "medium", maxWeightG: null, maxSideCm: null },
      { code: "large", maxWeightG: null, maxSideCm: null },
    ]);
    expect(catalog.forbiddenObjects, "FE-03").toEqual(body.forbidden_objects);
    expect(catalog.extras).toEqual([
      { code: "fragile", feeMillimes: null },
      { code: "declaredValue", feeMillimes: null },
      { code: "retry", feeMillimes: null },
      { code: "return", feeMillimes: 5_300 },
      { code: "failedPickup", feeMillimes: 5_400 },
    ]);
  });

  it.each([
    ["a 500", async () => new Response("{}", { status: 500 })],
    [
      "a cut",
      async () => {
        throw new Error("cut");
      },
    ],
  ])("%s gives no number and says unavailable", async (_name, fetch) => {
    const read = await reader();
    const { catalog, unavailable } = await read({ locale: "fr", flag: API, fetch });
    expect(unavailable).toBe(true);
    expect(catalog.offers.map((offer) => [offer.listed, offer.fromPriceMillimes])).toEqual([
      [true, null],
      [true, null],
      [true, null],
    ]);
    expect(catalog.extras.every((extra) => extra.feeMillimes === null)).toBe(true);
    expect(catalog.forbiddenObjects, "FE-03").toBeNull();
  });

  it("R205 R801: the terms announced are the API's; none when it fails", async () => {
    const read = await reader();
    const good = await read({ locale: "fr", flag: API, fetch: async () => ok() });
    expect(good.terms).toEqual({
      quoteValidityMinutes: 20,
      claimReportDelayHours: 72,
      claimAnswerHours: 24,
      promiseExpressHours: 6,
      promiseStandardDays: 3,
    });
    const failed = await read({
      locale: "ar",
      flag: API,
      fetch: async () => new Response("{}", { status: 500 }),
    });
    expect(failed.terms).toBeNull();
  });

  it("R205: on the mock the terms are today's values", async () => {
    const read = await reader();
    const { terms } = await read({ locale: "fr", flag: "" });
    expect(terms).toEqual(MOCK_TERMS);
  });

  it("gives up after 3 s of silence", async () => {
    const read = await reader();
    const fetch = (request: Request) =>
      new Promise<Response>((_, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    let result: boolean | undefined;
    void read({ locale: "fr", flag: API, fetch }).then((found) => (result = found.unavailable));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe(true);
  });

  it("keeps a good catalog for 60 s, then reads again", async () => {
    const read = await reader();
    const fetch = vi.fn(async () => ok());
    await read({ locale: "fr", flag: API, fetch });
    await vi.advanceTimersByTimeAsync(59_999);
    await read({ locale: "fr", flag: API, fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await read({ locale: "fr", flag: API, fetch });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never keeps a failure", async () => {
    const read = await reader();
    const fetch = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("{}", { status: 500 }))
      .mockImplementation(async () => ok());
    expect((await read({ locale: "fr", flag: API, fetch })).unavailable).toBe(true);
    expect((await read({ locale: "fr", flag: API, fetch })).unavailable).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps one catalog per language sent, and sends no cookie", async () => {
    const read = await reader();
    const seen: Request[] = [];
    const fetch = async (request: Request) => {
      seen.push(request);
      return ok();
    };
    await read({ locale: "fr", flag: API, fetch });
    await read({ locale: "en", flag: API, fetch });
    expect(seen.map((request) => request.headers.get("accept-language"))).toEqual(["fr", "en"]);
    expect(seen[0]?.url).toBe("http://api.test/v1/services");
    expect(seen[0]?.headers.get("cookie")).toBeNull();
  });

  it("is the mock, with every offer listed, when pricing is not on the API", async () => {
    const read = await reader();
    const fetch = vi.fn(async () => ok());
    const found = read({ locale: "fr", flag: "", fetch });
    await vi.advanceTimersByTimeAsync(1_000);
    const { catalog, unavailable } = await found;
    expect(unavailable).toBe(false);
    expect(catalog.offers.every((offer) => offer.listed && offer.fromPriceMillimes === null)).toBe(
      true,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
