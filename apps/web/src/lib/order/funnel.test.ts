import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Catalog } from "../data/ports";
import { loadDraft, saveDraft } from "./draft";
import {
  withDelegation,
  withPin,
  withSuggestion,
  delegationGroups,
  missingOptions,
  priceRows,
  serviceCard,
  typedAddress,
  withZoneRefusal,
  zoneName,
} from "./funnel";
import { addressDraftFromSaved } from "./saved";
import { quoteMatches, redirectFor } from "./steps";
import { apiReadyDraft, readyDraft } from "./test-draft";

// GH-158: what the screens show on the API.
const T0 = Date.parse("2026-11-04T08:30:00Z");

const zone = (id: string, name: string, nameAr: string, governorate: string) => ({
  id,
  name,
  nameAr,
  nameEn: name,
  governorate,
});

const catalog = (over: Partial<Catalog> = {}): Catalog => ({
  offers: [
    { code: "express", fromMillimes: 15_000, packagingMillimes: null, cutoffTime: null },
    { code: "standard", fromMillimes: 10_000, packagingMillimes: 2_000, cutoffTime: null },
  ],
  fragileFeeMillimes: null,
  parcelTypes: [],
  forbiddenObjects: null,
  declaredValueFeeMillimes: null,
  retryFeeMillimes: 0,
  returnFeeMillimes: 5_000,
  failedPickupFeeMillimes: 5_000,
  terms: {
    quoteValidityMinutes: 15,
    claimReportDelayHours: 48,
    claimAnswerHours: 48,
    promiseExpressHours: 12,
    promiseStandardDays: 1,
  },
  zones: [
    zone("t2", "La Marsa", "المرسى", "Tunis"),
    zone("a1", "Ariana Ville", "أريانة المدينة", "Ariana"),
    zone("t1", "Bab Bhar", "باب البحر", "Tunis"),
    zone("x1", "Ailleurs", "مكان آخر", "Nabeul"),
  ],
  ...over,
});

beforeEach(() => {
  useMemoryStorage();
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
});
afterEach(() => vi.unstubAllEnvs());

describe("the délégation select", () => {
  const labels: Record<string, string> = { ariana: "Ariana", tunis: "Tunis" };
  const groups = () => delegationGroups(catalog().zones, "fr", (key) => labels[key]!);

  it("groups by governorate, sorted, with the API's name for a governorate not translated", () => {
    expect(groups().map((g) => [g.label, g.zones.map((z) => z.label)])).toEqual([
      ["Ariana", ["Ariana Ville"]],
      ["Nabeul", ["Ailleurs"]],
      ["Tunis", ["Bab Bhar", "La Marsa"]],
    ]);
  });

  it("names a délégation in the page's language, and falls back to the given name", () => {
    expect(zoneName(catalog(), "t2", "ar", "?")).toBe("المرسى");
    expect(zoneName(catalog(), "t2", "fr", "?")).toBe("La Marsa");
    expect(zoneName(null, "t2", "ar", "La Marsa")).toBe("La Marsa");
  });

  it("an address is confirmed with a délégation and at least 3 characters", () => {
    const base = { text: "", confirmed: false, pin: null, zone: null, landmark: "" };
    expect(typedAddress({ ...base, zoneId: "t1" }, "12").confirmed).toBe(false);
    expect(typedAddress({ ...base, zoneId: "t1" }, "12 rue").confirmed).toBe(true);
    expect(typedAddress(base, "12 rue").confirmed).toBe(false);
    // Typing never moves the délégation.
    expect(typedAddress({ ...base, zoneId: "t1" }, "12 rue").zoneId).toBe("t1");
  });
});

describe("W13: an option GOFAST has not priced", () => {
  const parcel = { fragile: false, packaging: false };

  it("fragile with no fee, and packaging no offer prices, are not available", () => {
    expect(missingOptions(catalog(), parcel)).toEqual({
      fragile: "disabled",
      packaging: "ok",
    });
    const none = catalog({
      offers: [
        { code: "standard", fromMillimes: 10_000, packagingMillimes: null, cutoffTime: null },
      ],
    });
    expect(missingOptions(none, parcel).packaging).toBe("disabled");
  });

  it("an option already ticked stays clickable and blocks Continue: never removed silently", () => {
    expect(missingOptions(catalog(), { fragile: true, packaging: false }).fragile).toBe("blocking");
  });

  it("with no catalog nothing is disabled: W14 gets the API's answer", () => {
    expect(missingOptions(null, parcel)).toEqual({ fragile: "ok", packaging: "ok" });
  });
});

describe("W14: one card per service", () => {
  const draft = () => apiReadyDraft(T0);

  it("offered by the catalog and both zones: priced by a quote", () => {
    expect(serviceCard(draft(), "standard", catalog())).toBe("quote");
  });

  it("not in the catalog (Programmée today): not available yet", () => {
    expect(serviceCard(draft(), "scheduled", catalog())).toBe("notAvailable");
  });

  it("not offered by one of the zones", () => {
    const value = draft();
    value.recipient.address.zone = { status: "in-zone", services: ["express"], zone: "z" };
    expect(serviceCard(value, "standard", catalog())).toBe("notOffered");
  });

  it("packaging ticked and this offer has no packaging price", () => {
    const value = draft();
    value.parcel.packaging = true;
    const both = { status: "in-zone" as const, services: ["express", "standard"] as const };
    value.sender.address.zone = { ...both, services: [...both.services], zone: "a" };
    value.recipient.address.zone = { ...both, services: [...both.services], zone: "b" };
    expect(serviceCard(value, "express", catalog())).toBe("noPackaging");
    expect(serviceCard(value, "standard", catalog())).toBe("quote");
  });
});

describe("W15: the price lines of an API quote (R204)", () => {
  it("keeps every line: vat and stamp with no amount, and no surcharge as a plain line at 0", () => {
    const rows = priceRows(apiReadyDraft(T0).quote!);
    expect(rows.map((row) => row.kind)).toEqual([
      "base",
      "distance",
      "weight",
      "options",
      "packaging",
      "surcharge",
      "discount",
      "vat",
      "stamp",
    ]);
    expect(rows.find((row) => row.kind === "vat")?.amount).toBeNull();
    expect(rows.find((row) => row.kind === "stamp")?.amount).toBeNull();
  });

  it("a mock quote shows only the lines it has", () => {
    const quote = readyDraft(T0).quote!;
    delete (quote.lines as Partial<typeof quote.lines>).packaging;
    expect(priceRows(quote).map((row) => row.kind)).not.toContain("packaging");
  });
});

describe("a draft from the mock, opened on the API", () => {
  it("loses its confirmation, zone, pin and quote; the text stays", () => {
    const mock = readyDraft(T0);
    mock.sender.address.pin = { x: 0.5, y: 0.5 };
    saveDraft(mock, T0);
    const loaded = loadDraft(T0)!;
    expect(loaded.sender.address).toMatchObject({
      text: "Avenue Habib Bourguiba",
      confirmed: false,
      pin: null,
      zone: null,
    });
    expect(loaded.recipient.address.confirmed).toBe(false);
    expect(loaded.quote).toBeNull();
    expect(loaded.acceptedQuoteId).toBeNull();
  });

  it("is left alone while an order waits for its answer (R202)", () => {
    const mock = { ...readyDraft(T0), pendingSubmit: { fingerprint: "f" }, submitAttemptedAt: T0 };
    saveDraft(mock, T0);
    expect(loadDraft(T0)?.quote).not.toBeNull();
    expect(loadDraft(T0)?.sender.address.confirmed).toBe(true);
  });

  it("an API draft is kept as it is", () => {
    saveDraft(apiReadyDraft(T0), T0);
    expect(loadDraft(T0)?.quote).not.toBeNull();
    expect(loadDraft(T0)?.sender.address.confirmed).toBe(true);
  });

  it("a quote that is not the API's never matches there", () => {
    expect(quoteMatches(readyDraft(T0))).toBe(false);
  });

  it("a saved address fills the text only: no zone check, the délégation is picked by hand", async () => {
    expect(await addressDraftFromSaved("Avenue Habib Bourguiba", "Face à la poste")).toEqual({
      text: "Avenue Habib Bourguiba",
      landmark: "Face à la poste",
      confirmed: false,
      pin: null,
      zone: null,
    });
  });
});

describe("a quote that refuses an address", () => {
  it("out of zone: that side is marked and the guard goes to W17", () => {
    const next = withZoneRefusal(apiReadyDraft(T0), { arrival: "outOfZone" });
    expect(next.recipient.address.zone).toEqual({ status: "out-of-zone" });
    expect(next.sender.address.zone?.status).toBe("in-zone");
    expect(redirectFor(next, "review", T0)).toBe("outOfZone");
  });

  it("unconfirmed: the délégation is picked again, the text stays", () => {
    const next = withZoneRefusal(apiReadyDraft(T0), { departure: "addressUnconfirmed" });
    expect(next.sender.address).toMatchObject({
      text: "Avenue Habib Bourguiba",
      confirmed: false,
      zone: null,
    });
    expect(next.sender.address.zoneId).toBeUndefined();
    expect(redirectFor(next, "review", T0)).toBe("sender");
  });
});

describe("CMD-02: a picked suggestion", () => {
  const address = { text: "rue de", confirmed: false, pin: null, zone: null, landmark: "" };
  const pin = { x: 10.180512345, y: 36.798812345 };

  it("CMD-02: fills the text, rounds its pin and asks to move it", () => {
    expect(withSuggestion(address, "Rue de Rome, Tunis", pin)).toMatchObject({
      text: "Rue de Rome, Tunis",
      pin: { x: 10.180512, y: 36.798812 },
      pinText: "Rue de Rome, Tunis",
      suggested: true,
      confirmed: true,
    });
  });

  it("CMD-02: a pin moved by hand or a délégation picked no longer asks", () => {
    const picked = withSuggestion(address, "Rue de Rome", pin);
    expect(withPin(picked, { x: 10.2, y: 36.8 }).suggested).toBeUndefined();
    expect(withDelegation(picked, "a").suggested).toBeUndefined();
  });

  it("CMD-02: the draft keeps the request to move the pin over a reload", () => {
    useMemoryStorage();
    const draft = apiReadyDraft(Date.now());
    draft.sender.address = withSuggestion(draft.sender.address, "Rue de Rome", pin);
    saveDraft(draft);
    expect(loadDraft()?.sender.address.suggested).toBe(true);
  });
});
