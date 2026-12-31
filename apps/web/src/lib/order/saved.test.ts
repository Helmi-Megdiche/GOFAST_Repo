import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import { setClock } from "./clock";
import { checkZone } from "../data/zones";
import { emptyDraft, loadDraft, updateDraft } from "./draft";
import { addressDraftFromSaved, confirmedText, seedFromSavedRecipient } from "./saved";

const T0 = Date.parse("2026-11-04T08:30:00Z");

beforeEach(() => {
  useMemoryStorage();
  setClock(() => T0);
});

describe("saved addresses in the order flow (CMD-02, R201)", () => {
  it("a saved address in zone arrives confirmed, with its zone checked now", async () => {
    const draft = await addressDraftFromSaved("Rue Ibn Khaldoun", "Près de la pharmacie");
    expect(draft).toMatchObject({
      text: "Rue Ibn Khaldoun",
      confirmed: true,
      pin: null,
      landmark: "Près de la pharmacie",
    });
    expect(draft.zone?.status).toBe("in-zone");
  });

  it("a saved address that is out of zone now arrives out of zone, so the step goes to W17", async () => {
    const draft = await addressDraftFromSaved("Route de Sousse km 40", "");
    expect(draft.confirmed).toBe(true);
    expect(draft.zone).toEqual({ status: "out-of-zone" });
  });

  it("a saved address ends in the same state as a typed address whose suggestion was picked", async () => {
    const zone = await checkZone("Rue Ibn Khaldoun");
    const picked = { ...emptyDraft(T0).sender.address, ...confirmedText("Rue Ibn Khaldoun", zone) };
    expect(await addressDraftFromSaved("Rue Ibn Khaldoun", "")).toEqual(picked);
  });

  it("APP-06 R202: an order that waits for its answer keeps its recipient", async () => {
    updateDraft((draft) => ({
      ...draft,
      recipient: { ...draft.recipient, name: "Salma K." },
      submitAttemptedAt: T0,
      pendingSubmit: { fingerprint: "fp" },
    }));
    const before = loadDraft(T0);
    await seedFromSavedRecipient({
      id: "rcp-1",
      name: "Karim S.",
      phone: "+21622000110",
      address: "Avenue Habib Bourguiba",
      landmark: "",
      locale: "fr",
      pin: null,
    });
    expect(loadDraft(T0)).toEqual(before);
  });

  it("'Lui envoyer un colis' fills the recipient of the draft and nothing of the sender", async () => {
    updateDraft((draft) => ({
      ...draft,
      recipient: { ...draft.recipient, name: "Salma K.", instructions: "code 1234" },
    }));
    await seedFromSavedRecipient({
      id: "rcp-1",
      name: "Karim S.",
      phone: "+21622000110",
      address: "Avenue Habib Bourguiba",
      landmark: "2e étage",
      locale: "ar",
      pin: null,
    });
    const draft = loadDraft(T0)!;
    expect(draft.recipient).toMatchObject({
      name: "Karim S.",
      phone: "+21622000110",
      instructions: "",
      smsLanguage: "ar",
      save: false,
      address: { text: "Avenue Habib Bourguiba", confirmed: true, landmark: "2e étage" },
    });
    expect(draft.recipient.address.zone?.status).toBe("in-zone");
    expect(draft.sender.name).toBe("");
    expect(draft.sender.address.text).toBe("");
  });
});

describe("CMD-02: a saved pin picked in the order form", () => {
  const PIN = { x: 10.181532, y: 36.806495 };
  afterEach(() => vi.unstubAllEnvs());

  it("CMD-02 R201: on the API the pin comes back, its zone still to be checked", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
    const draft = await addressDraftFromSaved("12 Rue de Rome ", "Porte bleue", PIN);
    expect(draft).toEqual({
      text: "12 Rue de Rome ",
      landmark: "Porte bleue",
      pin: PIN,
      pinText: "12 Rue de Rome",
      zoneId: undefined,
      zone: null,
      confirmed: false,
    });
  });

  it("CMD-02: without a pin the délégation is picked by hand, and 'Lui envoyer un colis' takes the pin", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
    expect(await addressDraftFromSaved("Rue A", "", null)).toMatchObject({
      pin: null,
      confirmed: false,
    });
    await seedFromSavedRecipient({
      id: "rcp-1",
      name: "Karim S.",
      phone: "+21622000110",
      address: "Rue A",
      landmark: "",
      locale: "fr",
      pin: PIN,
    });
    expect(loadDraft(T0)!.recipient.address).toMatchObject({ pin: PIN, pinText: "Rue A" });
  });

  it("CMD-02: a saved délégation comes back with the address, its zone still to be checked", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
    expect(await addressDraftFromSaved("12 Rue de Rome", "", null, "zone-1")).toMatchObject({
      zoneId: "zone-1",
      zone: null,
      confirmed: true,
    });
  });
});
