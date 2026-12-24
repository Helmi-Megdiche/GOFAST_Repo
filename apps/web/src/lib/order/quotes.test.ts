import { describe, expect, it } from "vitest";
import type { PricingPort, QuoteAnswer, QuoteAsk } from "../data/ports";
import { createApiPricing } from "../api/pricing";
import { createApiClient } from "../api/client";
import { createQuoteDesk } from "./quotes";

const T0 = Date.parse("2026-11-04T08:30:00Z");
const MINUTE = 60_000;

const address = (zoneId: string) => ({
  text: "1 rue A",
  landmark: "",
  confirmed: true,
  pin: null,
  zone: null,
  zoneId,
});

const askFor = (
  service: "express" | "standard",
  over: Partial<{
    weightG: number;
    from: string;
    to: string;
    declared: number | null;
    pickup: string;
  }> = {},
): QuoteAsk => ({
  input: {
    service,
    parcelType: "small",
    parcels: [{ weightG: over.weightG ?? 2000 }],
    fragile: false,
    packaging: false,
    zone: "arrival",
    from: "1 rue A",
    to: "2 rue B",
  },
  departure: address(over.from ?? "departure"),
  arrival: address(over.to ?? "arrival"),
  declaredValueMillimes: over.declared ?? null,
  pickupStartAt: over.pickup ?? "2026-11-05T09:00:00.000Z",
});

const priced = (id: string): QuoteAnswer => ({
  status: "ok",
  quote: {
    id,
    input: askFor("standard").input,
    lines: {},
    totalMillimes: 10_000,
    surcharges: [],
    quotedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 15 * MINUTE).toISOString(),
  },
});

/** A pricing port whose quote answers are released by the test, in any order. */
function slowPort() {
  const sent: { ask: QuoteAsk; answer: (value: QuoteAnswer) => void }[] = [];
  const base = createApiPricing(createApiClient({ baseUrl: "http://web.test" }));
  const port: PricingPort = {
    ...base,
    quote: (ask) => new Promise((answer) => sent.push({ ask, answer })),
  };
  return { port, sent };
}

describe("quote desk (GH-158, no request storm, no stale answer)", () => {
  it("asks again when a pin is placed or moved (CMD-02)", () => {
    const { port, sent } = slowPort();
    const desk = createQuoteDesk(
      () => port,
      () => T0,
      () => null,
    );
    const ask = askFor("standard");
    const pinned = (x: number) => ({
      ...ask,
      departure: { ...ask.departure, pin: { x, y: 36.8 } },
    });
    for (const one of [ask, pinned(10.1), pinned(10.2), pinned(10.2)]) void desk.ask(one);
    expect(sent).toHaveLength(3);
  });

  it("asks once per offer and key while the quote is valid", async () => {
    const { port, sent } = slowPort();
    let clock = T0;
    const desk = createQuoteDesk(
      () => port,
      () => clock,
    );
    const first = Promise.all([desk.ask(askFor("express")), desk.ask(askFor("standard"))]);
    sent.forEach((call, i) => call.answer(priced(`q${i}`)));
    await first;
    // Back and forth on W14.
    await desk.ask(askFor("express"));
    await desk.ask(askFor("standard"));
    clock = T0 + 14 * MINUTE;
    await desk.ask(askFor("standard"));
    expect(sent).toHaveLength(2);

    clock = T0 + 15 * MINUTE;
    void desk.ask(askFor("standard"));
    expect(sent).toHaveLength(3);
  });

  it("asks again in the last 30 seconds, not to meet a 410", async () => {
    const { port, sent } = slowPort();
    let clock = T0;
    const desk = createQuoteDesk(
      () => port,
      () => clock,
    );
    const first = desk.ask(askFor("standard"));
    sent[0]!.answer(priced("q1"));
    await first;
    clock = T0 + 15 * MINUTE - 31_000;
    await desk.ask(askFor("standard"));
    expect(sent).toHaveLength(1);
    clock = T0 + 15 * MINUTE - 30_000;
    void desk.ask(askFor("standard"));
    expect(sent).toHaveLength(2);
  });

  it("one request for the same key asked twice while it is on its way", async () => {
    const { port, sent } = slowPort();
    const desk = createQuoteDesk(
      () => port,
      () => T0,
    );
    const a = desk.ask(askFor("standard"));
    const b = desk.ask(askFor("standard"));
    expect(sent).toHaveLength(1);
    sent[0]!.answer(priced("q1"));
    expect(await a).toEqual(await b);
  });

  it.each([
    ["a weight", { weightG: 3000 }],
    ["the departure délégation", { from: "other" }],
    ["the delivery délégation", { to: "other" }],
    ["the declared value", { declared: 1000 }],
    ["the pickup slot (R207)", { pickup: "2026-11-05T21:00:00.000Z" }],
  ])("a change of %s is a new key", async (_name, over) => {
    const { port, sent } = slowPort();
    const desk = createQuoteDesk(
      () => port,
      () => T0,
    );
    const first = desk.ask(askFor("standard"));
    sent[0]!.answer(priced("q1"));
    await first;
    void desk.ask(askFor("standard", over));
    expect(sent).toHaveLength(2);
  });

  it("a slow answer for an older key is dropped when the newer one is already in", async () => {
    const { port, sent } = slowPort();
    const desk = createQuoteDesk(
      () => port,
      () => T0,
    );
    const a = desk.ask(askFor("standard", { weightG: 2000 }));
    const b = desk.ask(askFor("standard", { weightG: 3000 }));
    sent[1]!.answer(priced("B"));
    expect(await b).toMatchObject({ status: "ok", quote: { id: "B" } });
    sent[0]!.answer(priced("A"));
    expect(await a).toBeNull();
  });

  it("a refusal is not kept", async () => {
    const { port, sent } = slowPort();
    const desk = createQuoteDesk(
      () => port,
      () => T0,
    );
    const first = desk.ask(askFor("standard"));
    sent[0]!.answer({ status: "unavailable" });
    await first;
    void desk.ask(askFor("standard"));
    expect(sent).toHaveLength(2);
  });

  it("forget(): a quote the server refused is never given again, not even one still on its way", async () => {
    const { port, sent } = slowPort();
    const desk = createQuoteDesk(
      () => port,
      () => T0,
    );
    const first = desk.ask(askFor("standard"));
    desk.forget();
    sent[0]!.answer(priced("dead"));
    expect(await first).toBeNull();
    void desk.ask(askFor("standard"));
    expect(sent).toHaveLength(2);
  });
});

describe("the quote desk and the session (ADM2, R206)", () => {
  it("asks again once somebody else is signed in, and drops the answer asked as the one before", async () => {
    const { port, sent } = slowPort();
    let who: string | null = null;
    const desk = createQuoteDesk(
      () => port,
      () => T0,
      () => who,
    );
    const guest = desk.ask(askFor("standard"));
    sent[0]!.answer(priced("guest"));
    await guest;
    who = "merchant-1";
    const mine = desk.ask(askFor("standard"));
    expect(sent).toHaveLength(2);
    who = null; // signed out while the merchant's price was on its way
    sent[1]!.answer(priced("merchant"));
    expect(await mine).toBeNull();
    void desk.ask(askFor("standard"));
    expect(sent).toHaveLength(3);
  });
});
