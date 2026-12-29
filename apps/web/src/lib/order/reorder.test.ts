import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderCopyView } from "../data/ports";
import { setSession, signOut, type Session } from "../data/session";
import { readJson, useMemoryStorage } from "../storage";
import { setClock } from "./clock";
import {
  addressMark,
  contactMark,
  emptyDraft,
  loadDraft,
  lockDraft,
  saveDraft,
  updateDraft,
} from "./draft";
import { draftHasInput, seedFromOrder } from "./reorder";
import { parcelSchema, parcelWeightsG } from "./schemas";

const checkZone = vi.fn();
vi.mock("../api/domains", () => ({ usesApi: () => true }));
vi.mock("../data", () => ({ pricingPort: () => ({ checkZone }) }));

const T0 = Date.parse("2026-11-04T08:30:00Z");
const SESSION = { userId: "u1", accountId: "u1", kind: "customer" } as Session;
const PIN = { x: 10.18, y: 36.8 };

const copy = (over: Partial<OrderCopyView["parcel"]> = {}): OrderCopyView => ({
  sender: {
    name: "Amel Test",
    phone: "+21698000001",
    address: { text: " 1 rue A ", landmark: "Porte bleue", pin: PIN, zoneId: "z-old" },
  },
  recipient: {
    name: "Sami Test",
    phone: "+21698000002",
    address: { text: "2 rue B", landmark: "", pin: null, zoneId: "z2" },
    instructions: "Code 12",
    smsLanguage: "ar",
  },
  parcel: {
    type: "medium",
    weightsG: [2500, 2000],
    content: "Livres",
    declaredValueMillimes: 48_500,
    fragile: true,
    packaging: true,
    codMillimes: [0, 0],
    ...over,
  },
  service: "standard",
});

const inZone = (zone: string) => ({ status: "in-zone", zone, services: ["express", "standard"] });

beforeEach(() => {
  useMemoryStorage();
  setClock(() => T0);
  setSession(SESSION);
  checkZone.mockReset();
  checkZone.mockImplementation(async (address: { pin?: unknown; zoneId?: string }) =>
    inZone(address.pin ? "z1" : address.zoneId!),
  );
});

describe("CMD-11: a new order from a past one", () => {
  it("fills a new draft, with a new key and the zones checked now", async () => {
    const before = saveDraft(emptyDraft(T0));
    expect(await seedFromOrder(copy(), SESSION)).toBe("seeded");
    const draft = loadDraft()!;
    expect(draft.idempotencyKey).not.toBe(before.idempotencyKey);
    expect(draft.sender).toEqual({
      address: {
        text: " 1 rue A ",
        landmark: "Porte bleue",
        pin: PIN,
        pinText: "1 rue A",
        zoneId: "z1",
        zone: inZone("z1"),
        confirmed: true,
      },
      name: "Amel Test",
      phone: "+21698000001",
      slot: null,
    });
    expect(draft.recipient).toMatchObject({
      address: { text: "2 rue B", zoneId: "z2", pin: null, zone: inZone("z2"), confirmed: true },
      name: "Sami Test",
      phone: "+21698000002",
      instructions: "Code 12",
      smsLanguage: "ar",
      save: false,
    });
    expect(draft.parcel).toEqual({
      type: "medium",
      count: "2",
      weights: ["2,5", "2"],
      content: "Livres",
      declaredValueMillimes: 48_500,
      declaredValueInvalid: false,
      fragile: true,
      packaging: true,
    });
    expect(draft.service).toEqual({ code: "standard", slot: null });
  });

  it("R205 R206: copies no quote, promo code, payment, terms or verified phone", async () => {
    updateDraft((draft) => ({
      ...draft,
      payment: "cashPickup",
      termsAccepted: true,
      freightPayerAccepted: true,
      promoCode: "OLD",
      acceptedQuoteId: "q",
      previousTotalMillimes: 1,
      verifiedPhone: "+21698000001",
    }));
    await seedFromOrder(copy(), SESSION);
    const draft = loadDraft()!;
    expect(draft).toMatchObject({
      quote: null,
      acceptedQuoteId: null,
      previousTotalMillimes: null,
      payment: null,
      termsAccepted: false,
      verifiedPhone: null,
      pendingSubmit: null,
      submitAttemptedAt: null,
    });
    expect(draft.promoCode).toBeUndefined();
    expect(draft.freightPayerAccepted).toBeUndefined();
  });

  it("the weights are read by the W13 field in fr, ar and en", async () => {
    await seedFromOrder(copy(), SESSION);
    const { parcel } = loadDraft()!;
    expect(parcelWeightsG(parcel.count, parcel.weights)).toEqual([2500, 2000]);
    for (const locale of ["fr", "ar", "en"] as const) {
      const parsed = parcelSchema(locale).safeParse({ ...parcel, declaredValue: "" });
      expect(parsed.success).toBe(true);
    }
  });

  it("an unanswered zone check leaves the zone for the step to check", async () => {
    checkZone.mockResolvedValue({ status: "unavailable" });
    await seedFromOrder(copy(), SESSION);
    const draft = loadDraft()!;
    expect(draft.sender.address).toMatchObject({ pin: PIN, zone: null });
    expect(draft.sender.address.zoneId).toBeUndefined();
    expect(draft.recipient.address).toMatchObject({ zoneId: "z2", zone: null });
  });

  it("R201: a side out of zone is kept as such", async () => {
    checkZone.mockResolvedValue({ status: "out-of-zone" });
    await seedFromOrder(copy(), SESSION);
    expect(loadDraft()!.recipient.address).toMatchObject({
      confirmed: true,
      zone: { status: "out-of-zone" },
    });
  });

  it("R202: a draft waiting for its order answer is untouched", async () => {
    updateDraft((draft) => ({
      ...draft,
      submitAttemptedAt: T0,
      pendingSubmit: { fingerprint: "fp" },
    }));
    const before = loadDraft();
    expect(await seedFromOrder(copy(), SESSION)).toBe("kept");
    expect(loadDraft()).toEqual(before);
  });

  it("GH-143: a locked draft is untouched", async () => {
    updateDraft((draft) => ({ ...draft, sender: { ...draft.sender, name: "Salma K." } }));
    lockDraft("u2");
    const before = readJson("fg.order.draft.v1");
    expect(await seedFromOrder(copy(), SESSION)).toBe("kept");
    expect(readJson("fg.order.draft.v1")).toEqual(before);
  });

  it("writes nothing when the person signed out during the zone checks", async () => {
    checkZone.mockImplementation(async () => {
      signOut();
      return inZone("z1");
    });
    expect(await seedFromOrder(copy(), SESSION)).toBe("dropped");
    expect(loadDraft()).toBeNull();
  });

  it("writes nothing when the screen was left", async () => {
    expect(await seedFromOrder(copy(), SESSION, { wanted: () => false })).toBe("dropped");
    expect(loadDraft()).toBeNull();
  });

  it("an empty draft or a pickup slot alone is nothing to lose", () => {
    const draft = emptyDraft(T0);
    expect(draftHasInput(null)).toBe(false);
    expect(draftHasInput(draft)).toBe(false);
    const slot = { id: "s", startUtc: "a", endUtc: "b" };
    expect(draftHasInput({ ...draft, sender: { ...draft.sender, slot } })).toBe(false);
    expect(draftHasInput({ ...draft, parcel: { ...draft.parcel, content: "x" } })).toBe(true);
    expect(
      draftHasInput({
        ...draft,
        recipient: { ...draft.recipient, address: { ...draft.recipient.address, text: "r" } },
      }),
    ).toBe(true);
  });

  it("O3: a name and phone the form filled in are nothing to lose; changed or typed ones are", () => {
    const draft = emptyDraft(T0);
    const own = { name: "Amel Test", phone: "+216 98 000 001" };
    const sender = { ...draft.sender, ...own, prefilledContact: contactMark(own) };
    expect(draftHasInput({ ...draft, sender })).toBe(false);
    expect(draftHasInput({ ...draft, sender: { ...sender, name: "Salma" } })).toBe(true);
    expect(draftHasInput({ ...draft, sender: { ...draft.sender, ...own } })).toBe(true);
  });

  it("in the app, a sender filled in from the account is nothing to lose; a recipient is", () => {
    const draft = emptyDraft(T0);
    const sender = { ...draft.sender, name: "Amel Test", phone: "+21698000001" };
    expect(draftHasInput({ ...draft, sender }, true)).toBe(false);
    expect(draftHasInput({ ...draft, sender })).toBe(true);
    const recipient = { ...draft.recipient, name: "r" };
    expect(draftHasInput({ ...draft, sender, recipient }, true)).toBe(true);
    const filled = { ...sender.address, text: "12 Rue Test", landmark: "Porte bleue", pin: PIN };
    const at = (change: Partial<typeof filled> & { zoneId?: string }) => ({
      ...draft,
      sender: {
        ...sender,
        address: { ...filled, prefilledMark: addressMark(filled), ...change },
      },
    });
    expect(draftHasInput(at({}), true)).toBe(false);
    for (const change of [
      { text: "7 Rue Autre" },
      { landmark: "3e etage" },
      { pin: { x: 10.2, y: 36.8 } },
      { zoneId: "z2" },
    ])
      expect(draftHasInput(at(change), true), JSON.stringify(change)).toBe(true);
  });
});
