import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import { loadDraft, saveDraft } from "./draft";
import { exampleAvailableSlots } from "./example-data";
import { priceInputOf, quoteAskOf, quoteMatches, redirectFor, withNewQuote } from "./steps";
import { buildOrderRequest } from "./request";
import { apiReadyDraft, ARRIVAL_ID, DEPARTURE_ID, readyDraft } from "./test-draft";
import { toOrderCreate } from "../api/order-create";

// GH-158: what an API quote adds to the draft.
const T0 = Date.parse("2026-11-04T08:30:00Z");
const DEPARTURE = DEPARTURE_ID;
const ARRIVAL = ARRIVAL_ID;
const apiDraft = () => apiReadyDraft(T0);

beforeEach(() => {
  useMemoryStorage();
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
});
afterEach(() => vi.unstubAllEnvs());

describe("an API quote in the draft (GH-158)", () => {
  it("survives a reload although vat and stamp have no amount", () => {
    saveDraft(apiDraft(), T0);
    expect(loadDraft(T0)?.quote).not.toBeNull();
    expect(loadDraft(T0)?.quote?.api?.unpricedLines).toEqual(["vat", "stamp"]);
    expect(loadDraft(T0)?.sender.address.zoneId).toBe(DEPARTURE);
  });

  it("a line missing without being declared unpriced still drops the quote", () => {
    const draft = apiDraft();
    const quote = draft.quote!;
    saveDraft({ ...draft, quote: { ...quote, api: { ...quote.api!, unpricedLines: [] } } }, T0);
    expect(loadDraft(T0)?.quote).toBeNull();
  });

  it("no longer matches after another departure délégation or declared value (RV-05)", () => {
    const draft = apiDraft();
    expect(quoteMatches(draft)).toBe(true);
    const moved = {
      ...draft,
      sender: { ...draft.sender, address: { ...draft.sender.address, zoneId: ARRIVAL } },
    };
    expect(quoteMatches(moved)).toBe(false);
    const declared = { ...draft, parcel: { ...draft.parcel, declaredValueMillimes: 1_000 } };
    expect(quoteMatches(declared)).toBe(false);
  });

  it("R207: another pickup slot is a new price, asked with its start", () => {
    const draft = apiDraft();
    expect(quoteAskOf(draft)?.pickupStartAt).toBe(draft.sender.slot!.startUtc);
    const later = exampleAvailableSlots(T0)[1]!;
    const moved = { ...draft, sender: { ...draft.sender, slot: later } };
    expect(quoteAskOf(moved)?.pickupStartAt).toBe(later.startUtc);
    expect(quoteMatches(moved)).toBe(false);
  });

  it("no longer matches after another delivery délégation (RV-38)", () => {
    const draft = apiDraft();
    // The same zone result and text: only the picked délégation moved.
    const address = { ...draft.recipient.address, zoneId: DEPARTURE };
    const moved = { ...draft, recipient: { ...draft.recipient, address } };
    expect(quoteMatches(moved)).toBe(false);
    expect(redirectFor(moved, "review", T0)).toBe("service");
  });

  it("the guard lets a priced draft reach W15 with packaging, before the catalog is read", () => {
    const draft = apiDraft();
    const parcel = { ...draft.parcel, packaging: true };
    const input = priceInputOf({ ...draft, parcel })!;
    const packed = { ...draft, parcel, quote: { ...draft.quote!, input } };
    expect(redirectFor(packed, "review", T0)).toBeNull();
  });

  it("the quote request carries both délégations and the declared value", () => {
    const ask = quoteAskOf(apiDraft());
    expect(ask?.departure.zoneId).toBe(DEPARTURE);
    expect(ask?.arrival.zoneId).toBe(ARRIVAL);
    expect(ask?.declaredValueMillimes).toBe(48_500);
    expect(quoteAskOf(apiDraft(), "express")?.input.service).toBe("express");
  });

  it("the order carries zone_id, the quoted text and no pin", () => {
    const body = toOrderCreate(buildOrderRequest(apiDraft(), true)!);
    expect(body.sender.address).toEqual({
      text: "Avenue Habib Bourguiba",
      landmark: "",
      zone_id: DEPARTURE,
    });
    expect(body.recipient.address.zone_id).toBe(ARRIVAL);
  });

  it("a new price after a refused attempt is a new attempt with a new key", () => {
    const refused = { ...apiDraft(), submitAttemptedAt: T0 };
    const next = withNewQuote(refused, { ...refused.quote!, id: "q2" });
    expect(next.idempotencyKey).not.toBe(refused.idempotencyKey);
    expect(next.submitAttemptedAt).toBeNull();
  });

  it("the key stays while no order was ever sent with it, or while its answer is awaited (R202)", () => {
    const unsent = apiDraft();
    expect(withNewQuote(unsent, unsent.quote!).idempotencyKey).toBe(unsent.idempotencyKey);
    const waiting = { ...unsent, submitAttemptedAt: T0, pendingSubmit: { fingerprint: "f" } };
    expect(withNewQuote(waiting, unsent.quote!).idempotencyKey).toBe(unsent.idempotencyKey);
  });

  it("mock: a recalculated price keeps the key, as before", () => {
    vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "");
    const draft = { ...readyDraft(T0), submitAttemptedAt: T0 };
    expect(withNewQuote(draft, draft.quote!).idempotencyKey).toBe(draft.idempotencyKey);
  });
});
