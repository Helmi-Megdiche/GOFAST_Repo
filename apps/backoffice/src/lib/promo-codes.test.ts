import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  approvePromoCode,
  canApprovePromo,
  canPreparePromo,
  canStopPromo,
  createPromoCode,
  emptyPromoForm,
  fetchPromoCodes,
  maxCost,
  parsePromoForm,
  promoFieldOf,
  promoRefusalOf,
  stopPromoCode,
  type PromoForm,
} from "./promo-codes";

// CMD-10 (XA2): the promo codes of A25. The rights, the form, the refusals and the calls.

const today = "2026-12-23";
const form = (over: Partial<PromoForm> = {}): PromoForm => ({
  ...emptyPromoForm(),
  code: " bien venue-20 ",
  percent: "20",
  ceiling: "5,000",
  startsOn: "2026-12-24",
  endsOn: "2027-01-31",
  maxUses: "100",
  ...over,
});
const errorsOf = (over: Partial<PromoForm>) => {
  const parsed = parsePromoForm(form(over), "fr", today);
  return parsed.ok ? {} : parsed.errors;
};
const error = (code: string, name = "x", reason?: string) => ({
  error: { code, fields: reason ? [{ name, reason }] : [] },
});

describe("CMD-10 rights on the promo codes", () => {
  it("operations and admin prepare, management approves, all three stop, the accountant reads", () => {
    expect(canPreparePromo("operations")).toBe(true);
    expect(canPreparePromo("admin")).toBe(true);
    expect(canPreparePromo("management")).toBe(false);
    expect(canPreparePromo("accountant")).toBe(false);
    expect(canApprovePromo("management")).toBe(true);
    expect(canApprovePromo("admin")).toBe(false);
    expect(canStopPromo("operations")).toBe(true);
    expect(canStopPromo("admin")).toBe(true);
    expect(canStopPromo("management")).toBe(true);
    expect(canStopPromo("accountant")).toBe(false);
  });
});

describe("CMD-10 the new code form", () => {
  it("builds a percent code, normalised, in millimes, one use per customer by default", () => {
    expect(parsePromoForm(form(), "fr", today)).toEqual({
      ok: true,
      body: {
        code: "BIENVENUE-20",
        kind: "percent",
        percent: 20,
        max_discount_millimes: 5000,
        starts_on: "2026-12-24",
        ends_on: "2027-01-31",
        max_uses: 100,
        max_uses_per_customer: 1,
      },
    });
  });
  it("builds an amount code with no percent and no ceiling", () => {
    const parsed = parsePromoForm(form({ kind: "amount", amount: "3" }), "fr", today);
    expect(parsed.ok && parsed.body).toEqual({
      code: "BIENVENUE-20",
      kind: "amount",
      amount_millimes: 3000,
      starts_on: "2026-12-24",
      ends_on: "2027-01-31",
      max_uses: 100,
      max_uses_per_customer: 1,
    });
  });
  it("reads Arabic-Indic digits", () => {
    const parsed = parsePromoForm(form({ percent: "١٥", maxUses: "١٠" }), "ar", today);
    expect(parsed.ok && parsed.body).toMatchObject({ percent: 15, max_uses: 10 });
  });
  it("mirrors the contract", () => {
    expect(errorsOf({ code: "" })).toEqual({ code: "required" });
    expect(errorsOf({ code: "abc" })).toEqual({ code: "format" });
    expect(errorsOf({ code: "-ABCD" })).toEqual({ code: "format" });
    for (const percent of ["", "0", "101", "2,5"])
      expect(errorsOf({ percent })).toEqual({ percent: "percent" });
    for (const ceiling of ["", "0", "x"])
      expect(errorsOf({ ceiling })).toEqual({ ceiling: "amount" });
    expect(errorsOf({ kind: "amount", amount: "0" })).toEqual({ amount: "amount" });
    expect(errorsOf({ startsOn: "", endsOn: "" })).toEqual({
      startsOn: "required",
      endsOn: "required",
    });
    expect(errorsOf({ startsOn: "2026-12-22" })).toEqual({ startsOn: "past" });
    expect(errorsOf({ startsOn: today, endsOn: "2026-12-22" })).toEqual({ endsOn: "past" });
    expect(errorsOf({ startsOn: "2027-02-01" })).toEqual({ endsOn: "beforeStart" });
    for (const maxUses of ["", "0", "1000001", "1,5"])
      expect(errorsOf({ maxUses })).toEqual({ maxUses: "count" });
    expect(errorsOf({ perCustomer: "0" })).toEqual({ perCustomer: "count" });
    expect(errorsOf({ maxUses: "2", perCustomer: "3" })).toEqual({ perCustomer: "aboveTotal" });
  });
  it("shows the most the code can cost: total uses times the ceiling or the amount", () => {
    expect(maxCost(form(), "fr")).toBe(500_000);
    expect(maxCost(form({ kind: "amount", amount: "3,000" }), "fr")).toBe(300_000);
    expect(maxCost(form({ ceiling: "" }), "fr")).toBeNull();
    expect(maxCost(form({ maxUses: "x" }), "fr")).toBeNull();
    expect(maxCost(form({ maxUses: "1000000", ceiling: "999999999999" }), "fr")).toBeNull();
  });
});

describe("CMD-10 refusals land on their field", () => {
  it("names the field of codeTaken, pastDate and invalid", () => {
    const cases = [
      [422, "code", "codeTaken", "codeTaken", "code"],
      [422, "starts_on", "pastDate", "startsPast", "startsOn"],
      [422, "ends_on", "pastDate", "endsPast", "endsOn"],
      [422, "ends_on", "invalid", "endsInvalid", "endsOn"],
      [422, "max_uses_per_customer", "invalid", "perCustomerInvalid", "perCustomer"],
      [400, "code", "invalid", "codeInvalid", "code"],
      [400, "amount_millimes", "invalid", "amountInvalid", "amount"],
      [400, "max_discount_millimes", "invalid", "ceilingInvalid", "ceiling"],
    ] as const;
    for (const [status, name, reason, refusal, field] of cases) {
      expect(promoRefusalOf(status, error("X", name, reason))).toBe(refusal);
      expect(promoFieldOf(refusal)).toBe(field);
    }
  });
  it("names the other refusals, which have no field", () => {
    expect(promoRefusalOf(403, error("SAME_ACTOR", "id", "preparedBySelf"))).toBe("sameActor");
    expect(promoRefusalOf(403, error("ACCESS_DENIED"))).toBe("forbidden");
    expect(promoRefusalOf(404, error("NOT_FOUND"))).toBe("notFound");
    expect(promoRefusalOf(409, error("KEY_REUSED"))).toBe("keyReused");
    expect(promoRefusalOf(409, error("STATE_CONFLICT", "status", "notDraft"))).toBe("notDraft");
    expect(promoRefusalOf(409, error("STATE_CONFLICT", "status", "alreadyStopped"))).toBe(
      "alreadyStopped",
    );
    expect(promoRefusalOf(409, error("STATE_CONFLICT", "request", "busy"))).toBe("busy");
    expect(promoRefusalOf(422, error("RULE_REFUSED"))).toBe("invalid");
    expect(promoRefusalOf(503, error("X"))).toBeNull();
    expect(promoFieldOf("notDraft")).toBeNull();
  });
});

describe("CMD-10 the calls", () => {
  const answering = (status: number, body: unknown) => {
    const seen: { line: string; search: string; key: string | null }[] = [];
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        const url = new URL(request.url);
        seen.push({
          line: `${request.method} ${url.pathname}`,
          search: url.search,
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
  it("lists by cursor, and reads a 403 as forbidden", async () => {
    const page = answering(200, { items: [], next_cursor: "c2" });
    expect(await fetchPromoCodes(page.client, "c1")).toEqual({
      status: "ok",
      items: [],
      nextCursor: "c2",
    });
    expect(page.seen[0]).toMatchObject({ line: "GET /v1/promo-codes", search: "?cursor=c1" });
    expect(await fetchPromoCodes(answering(403, error("X")).client)).toEqual({
      status: "forbidden",
    });
  });
  it("creates, approves and stops with the Idempotency-Key", async () => {
    const api = answering(200, { id: "p1" });
    const body = parsePromoForm(form(), "fr", today);
    if (!body.ok) throw new Error("form");
    await createPromoCode(api.client, body.body, "k1");
    await approvePromoCode(api.client, "p1", "k2");
    await stopPromoCode(api.client, "p1", "k3");
    expect(api.seen.map((s) => [s.line, s.key])).toEqual([
      ["POST /v1/promo-codes", "k1"],
      ["POST /v1/promo-codes/p1/approve", "k2"],
      ["POST /v1/promo-codes/p1/stop", "k3"],
    ]);
  });
});
