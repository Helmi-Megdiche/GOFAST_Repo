import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../api/client";
import { mapOrderFailure } from "../api/errors";
import { createApiPricing } from "../api/pricing";
import type { PricingPort, QuoteAnswer, QuoteAsk } from "../data/ports";
import { useMemoryStorage, writeJson } from "../storage";
import { setClock } from "./clock";
import { DRAFT_KEY, loadDraft, saveDraft, type OrderDraft } from "./draft";
import { createQuoteDesk } from "./quotes";
import { isQuoteValid, quoteAskOf, quoteMatches, redirectFor } from "./steps";
import { submitOrder } from "./submit";
import { apiReadyDraft } from "./test-draft";

// CMD-10 (XA2): the promo code of the draft, its quotes, and an order refused for it.
const T0 = Date.parse("2026-11-04T08:30:00Z");

beforeEach(() => {
  useMemoryStorage();
  setClock(() => T0);
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const coded = (code = "BIENVENUE"): OrderDraft => {
  const draft = apiReadyDraft(T0);
  return {
    ...draft,
    promoCode: code,
    quote: { ...draft.quote!, api: { ...draft.quote!.api!, promoCode: code } },
  };
};

describe("CMD-10: the draft keeps the code", () => {
  it("a saved draft without the field still loads", () => {
    writeJson(DRAFT_KEY, apiReadyDraft(T0));
    expect(loadDraft(T0)?.promoCode ?? null).toBeNull();
    expect(loadDraft(T0)?.quote).not.toBeNull();
  });

  it("the code, the notice and the quote's code survive a reload", () => {
    saveDraft({ ...coded(), promoNotice: "invalid" }, T0);
    const loaded = loadDraft(T0);
    expect(loaded?.promoCode).toBe("BIENVENUE");
    expect(loaded?.promoNotice).toBe("invalid");
    expect(loaded?.quote?.api?.promoCode).toBe("BIENVENUE");
  });

  it("R205: every quote request sends the code, and a quote of another code does not match", () => {
    const draft = coded();
    expect(quoteAskOf(draft)?.promoCode).toBe("BIENVENUE");
    expect(quoteMatches(draft)).toBe(true);
    expect(quoteMatches({ ...draft, promoCode: null })).toBe(false);
    expect(quoteMatches({ ...draft, promoCode: "AUTRE" })).toBe(false);
    expect(quoteMatches({ ...apiReadyDraft(T0), promoCode: "BIENVENUE" })).toBe(false);
  });
});

describe("CMD-10: the quote desk", () => {
  it("keeps one quote per code", async () => {
    const asked: (string | null | undefined)[] = [];
    const port = {
      quote: (ask: QuoteAsk): Promise<QuoteAnswer> => {
        asked.push(ask.promoCode);
        return Promise.resolve({ status: "ok", quote: apiReadyDraft(T0).quote! });
      },
    } as unknown as PricingPort;
    const desk = createQuoteDesk(
      () => port,
      () => T0,
      () => null,
    );
    const ask = quoteAskOf(apiReadyDraft(T0))!;
    await desk.ask(ask);
    await desk.ask({ ...ask, promoCode: "BIENVENUE" });
    await desk.ask({ ...ask, promoCode: "BIENVENUE" });
    await desk.ask(ask);
    expect(asked).toEqual([null, "BIENVENUE"]);
  });
});

describe("CMD-10: the pricing adapter", () => {
  const port = (status: number, body: unknown) => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      sent.push(JSON.parse(await request.text()) as Record<string, unknown>);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    });
    return { sent, pricing: createApiPricing(createApiClient({ baseUrl: "http://api.test" })) };
  };
  const answer = {
    id: "33333333-3333-4333-8333-333333333333",
    departure: { zone_id: "a", zone_name: "A" },
    arrival: { zone_id: "b", zone_name: "B" },
    lines: [{ kind: "discount", unit_millimes: -1000, count: 1, millimes: -1000 }],
    total_millimes: 11_000,
    tax_basis: null,
    announced_fees: { retry_fee_millimes: 0, return_fee_millimes: 0, travel_fee_millimes: 0 },
    code_value_threshold_millimes: null,
    quoted_at: "2026-11-04T08:30:00Z",
    expires_at: "2026-11-04T08:45:00Z",
    promo_code: "BIENVENUE",
  };
  const ask = () => quoteAskOf(coded())!;

  it("sends promo_code and keeps the code and the discount the API answers", async () => {
    const { sent, pricing } = port(201, answer);
    const result = await pricing.quote(ask(), T0);
    expect(sent[0]?.promo_code).toBe("BIENVENUE");
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.quote.api?.promoCode).toBe("BIENVENUE");
    expect(result.quote.lines.discount?.totalMillimes).toBe(-1000);
  });

  it("sends no promo_code without a code", async () => {
    const { sent, pricing } = port(201, { ...answer, promo_code: null });
    const result = await pricing.quote({ ...ask(), promoCode: null }, T0);
    expect(sent[0]).not.toHaveProperty("promo_code");
    expect(result.status === "ok" && (result.quote.api?.promoCode ?? null)).toBeNull();
  });

  const refusal = {
    error: {
      code: "RULE_REFUSED",
      message: "x",
      trace_id: "t",
      fields: [{ name: "promo_code", reason: "promoInvalid" }],
    },
  };

  it("422 promoInvalid is a refused code", async () => {
    expect(await port(422, refusal).pricing.quote(ask(), T0)).toEqual({ status: "promoRefused" });
  });

  it("429 is the code limit only when a code was sent", async () => {
    const limited = { error: { code: "TOO_MANY_ATTEMPTS", message: "x", trace_id: "t" } };
    expect(await port(429, limited).pricing.quote(ask(), T0)).toEqual({ status: "promoLimited" });
    const plain = { ...ask(), promoCode: null };
    expect(await port(429, limited).pricing.quote(plain, T0)).toEqual({ status: "limited" });
  });

  it("422 on the order maps to promoInvalid", () => {
    expect(mapOrderFailure(422, refusal)).toEqual({ kind: "refused", error: "promoInvalid" });
  });
});

describe("CMD-10 R202: an order refused for its code", () => {
  it("creates nothing, takes the code off, kills the quote and stays on the review step", async () => {
    vi.stubEnv("API_ORIGIN", "http://api.test");
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => undefined });
    vi.stubGlobal("fetch", async (request: Request) =>
      request.method === "GET"
        ? new Response(JSON.stringify({ error: { code: "AUTH_REQUIRED" } }), { status: 401 })
        : new Response(
            JSON.stringify({
              error: {
                code: "RULE_REFUSED",
                message: "x",
                trace_id: "t",
                fields: [{ name: "promo_code", reason: "promoInvalid" }],
              },
            }),
            { status: 422, headers: { "content-type": "application/json" } },
          ),
    );
    const draft = saveDraft(coded(), T0);
    expect(await submitOrder(draft)).toEqual({ status: "refused", error: "promoInvalid" });
    const left = loadDraft(T0)!;
    expect(left.promoCode).toBeNull();
    expect(left.promoNotice).toBe("invalid");
    expect(left.pendingSubmit).toBeNull();
    expect(left.idempotencyKey).toBe(draft.idempotencyKey);
    expect(isQuoteValid(left.quote, T0)).toBe(false);
    // The dead quote still belongs to the order, so W15 opens and asks the new price.
    expect(redirectFor(left, "review", T0)).toBeNull();
  });
});
