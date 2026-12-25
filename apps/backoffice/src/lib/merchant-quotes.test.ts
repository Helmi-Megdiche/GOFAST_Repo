import { describe, expect, it } from "vitest";
import {
  QUOTE_VIEWS,
  canApproveQuote,
  canPrepareQuote,
  canReadQuotes,
  formFromQuote,
  blankQuoteForm,
  parseQuoteForm,
  parseQuotesFilters,
  quoteListQuery,
  quoteRefusalOf,
  quoteSteps,
  quotesSearch,
  type Quote,
  type QuoteForm,
} from "./merchant-quotes";

const fees = {
  distance_millimes: null,
  weight_included_g: 5000,
  weight_per_kg_millimes: 500,
  fragile_millimes: null,
};
const prices = [
  { service: "express" as const, zone_id: null, base_millimes: 8000, packaging_millimes: null },
];
const filled = (over: Partial<QuoteForm> = {}): QuoteForm => ({
  ...blankQuoteForm({ prices, fees }, "fr", {
    shop: " Maison Rim ",
    phone: "24 123 456",
    email: "",
  }),
  validUntil: "2030-03-31",
  limit: "500",
  terms: "30",
  ...over,
});
const link = { companyId: null, ticketRef: "T-0001" };
const errorsOf = (form: QuoteForm) => {
  const parsed = parseQuoteForm(form, link, "fr", "2030-03-01");
  return parsed.ok ? null : parsed.errors;
};

describe("GES-10: merchant quotes", () => {
  it("GES-10: DR14 reads, DR15 prepares, DR17 approves", () => {
    const roles = ["management", "operations", "agent", "accountant", "admin"] as const;
    expect(roles.filter(canReadQuotes)).toEqual([
      "management",
      "operations",
      "accountant",
      "admin",
    ]);
    expect(roles.filter(canPrepareQuote)).toEqual(["operations", "admin"]);
    expect(roles.filter(canApproveQuote)).toEqual(["management"]);
  });

  it("GES-10: an expired quote can only be withdrawn or refused", () => {
    expect(quoteSteps({ status: "approved", expired: true })).toMatchObject({
      accept: false,
      refuse: true,
      withdraw: true,
      approve: false,
    });
    expect(quoteSteps({ status: "draft", expired: true })).toMatchObject({
      approve: false,
      refuse: false,
      withdraw: true,
    });
    expect(quoteSteps({ status: "withdrawn", expired: false }).pdf).toBe(false);
    expect(quoteSteps({ status: "accepted", expired: false })).toMatchObject({
      contract: true,
      withdraw: true,
    });
    expect(quoteSteps({ status: "contracted", expired: false }).withdraw).toBe(false);
  });

  it("GES-10: the status chip lives in the address", () => {
    for (const view of QUOTE_VIEWS)
      expect(parseQuotesFilters(new URLSearchParams(quotesSearch({ view })))).toEqual({ view });
    expect(quoteListQuery({ view: "all" })).toEqual({});
    expect(quoteListQuery({ view: "draft" })).toEqual({ status: ["draft"] });
    expect(parseQuotesFilters(new URLSearchParams("etat=x"))).toEqual({ view: "all" });
  });

  it("GES-10: a form becomes the body of the contract, with no invented term", () => {
    const blank = blankQuoteForm(null, "fr");
    expect([blank.validUntil, blank.limit, blank.terms]).toEqual(["", "", ""]);
    expect(parseQuoteForm(filled(), link, "fr", "2030-03-01")).toEqual({
      ok: true,
      body: {
        ticket_ref: "T-0001",
        company_id: null,
        shop: "Maison Rim",
        phone: "+21624123456",
        email: null,
        valid_until: "2030-03-31",
        terms: {
          credit_limit_millimes: 500_000,
          payment_terms_days: 30,
          cod_cycle: "weekly",
          cod_offsets_overdue: false,
        },
        prices,
        fees,
      },
    });
  });

  it("GES-10: each wrong field is named", () => {
    expect(
      errorsOf(
        filled({
          shop: " ",
          phone: "12",
          email: "a@b",
          validUntil: "2030-02-28",
          limit: "",
          terms: "400",
          lines: [],
        }),
      ),
    ).toMatchObject({
      shop: "required",
      phone: "invalid",
      email: "invalid",
      validUntil: "past",
      limit: true,
      terms: true,
      noLines: true,
    });
    expect(errorsOf(filled({ validUntil: "" }))).toMatchObject({ validUntil: "required" });
    expect(errorsOf(filled({ shop: "x".repeat(121) }))).toMatchObject({ shop: "tooLong" });
    expect(errorsOf(filled({ validUntil: "2030-03-01" }))).toBeNull();
  });

  it("GES-10: a correction takes everything but the validity", () => {
    const quote = {
      shop: "Maison Rim",
      phone: "+21624123456",
      email: null,
      valid_until: "2030-01-01",
      terms: {
        credit_limit_millimes: 500_000,
        payment_terms_days: 15,
        cod_cycle: "weekly",
        cod_offsets_overdue: true,
      },
      prices,
      fees,
    } as unknown as Quote;
    expect(formFromQuote(quote, "fr")).toMatchObject({
      shop: "Maison Rim",
      validUntil: "",
      limit: "500,000",
      terms: "15",
      offsets: true,
    });
  });

  it("GES-10: each refusal of the contract has its own name", () => {
    const of = (status: number, reason?: string, code = "X", name = "status") =>
      quoteRefusalOf(status, { error: { code, fields: reason ? [{ name, reason }] : [] } });
    expect(of(403, "preparedBySelf", "SAME_ACTOR")).toBe("sameActor");
    expect(of(403)).toBe("forbidden");
    expect(of(404)).toBe("notFound");
    expect(of(409, undefined, "KEY_REUSED")).toBe("keyReused");
    for (const reason of [
      "notDraft",
      "expired",
      "notApproved",
      "alreadyClosed",
      "notAccepted",
      "alreadyContracted",
    ])
      expect(of(409, reason)).toBe(reason);
    for (const reason of ["otherCompany", "unknownZone", "notQuoteRequest", "unknownCompany"])
      expect(of(422, reason)).toBe(reason);
    expect(of(422, "pastDate", "X", "valid_until")).toBe("pastValidity");
    expect(of(422, "pastDate", "X", "effective_on")).toBe("pastStart");
    expect(of(400, "duplicate")).toBe("duplicate");
    expect(of(409)).toBe("busy");
    expect(of(400)).toBe("invalid");
    expect(of(503)).toBeNull();
  });
});
