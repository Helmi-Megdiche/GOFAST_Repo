import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useBrokenStorage, useMemoryStorage } from "../storage";
import { setClock } from "./clock";
import { DRAFT_RETENTION_MS } from "@fastgo/domain";
import {
  clearDraft,
  DRAFT_KEY,
  editDraft,
  emptyDraft,
  isDraftLocked,
  type OrderDraft,
  loadDraft,
  lockDraft,
  saveDraft,
  seedFromHome,
  startDraft,
  unlockDraft,
  updateDraft,
  withSenderPhone,
} from "./draft";
import { apiReadyDraft, readyDraft } from "./test-draft";

const T0 = Date.parse("2026-11-04T10:00:00Z");
let store: Map<string, string>;

beforeEach(() => {
  store = useMemoryStorage();
  // editDraft and loadDraft read the clock when no time is passed: pin it near the fixed T0 so the
  // 24 h retention never depends on the day the suite runs.
  setClock(() => T0 + 2);
});

afterEach(() => {
  setClock();
});

describe("a draft saved before the parcel count (PR 1b)", () => {
  const old = (count: string) => {
    const draft = JSON.parse(JSON.stringify(readyDraft(T0))) as { parcel: Record<string, unknown> };
    const { weights, packaging, ...rest } = draft.parcel;
    void weights;
    void packaging;
    draft.parcel = { ...rest, count, weightKg: "2,5" };
    return draft;
  };

  it("a one-parcel draft keeps its weight, loses its old quote and is saved in the new shape", () => {
    store.set(DRAFT_KEY, JSON.stringify(old("1")));
    const loaded = loadDraft(T0);
    expect(loaded?.parcel.weights).toEqual(["2,5"]);
    expect(loaded?.parcel.packaging).toBe(false);
    expect(loaded?.quote).toBeNull();
    expect(JSON.parse(store.get(DRAFT_KEY)!).parcel.weightKg).toBeUndefined();
  });

  it("an old draft with several parcels is not read and its key is removed", () => {
    store.set(DRAFT_KEY, JSON.stringify(old("3")));
    expect(loadDraft(T0)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });
});

describe("ADM4: a draft saved before the surcharges had a list", () => {
  const before = (draft: ReturnType<typeof readyDraft>) => {
    const stored = JSON.parse(JSON.stringify(draft)) as {
      quote: Record<string, unknown> & { api?: Record<string, unknown> };
    };
    delete stored.quote.surcharges;
    stored.quote.surcharge = { code: "rain", ceilingMillimes: 3_000 };
    return stored;
  };

  it("T38: a saved mock quote keeps its surcharge, with the amount of its line", () => {
    store.set(DRAFT_KEY, JSON.stringify(before(readyDraft(T0))));
    const quote = loadDraft(T0)?.quote;
    expect(quote?.surcharges).toEqual([
      { code: "rain", amountMillimes: 1_000, ceilingMillimes: 3_000 },
    ]);
  });

  it("T38: a saved API quote with no surcharge is read with none", () => {
    const stored = before(apiReadyDraft(T0));
    stored.quote.api!.surcharge = false;
    store.set(DRAFT_KEY, JSON.stringify(stored));
    const quote = loadDraft(T0)?.quote;
    expect(quote?.surcharges).toEqual([]);
    expect(quote?.id).toBeDefined();
  });
});

describe("draft v2: a v1 draft is migrated, never dropped (GH-10, RV-08)", () => {
  // One ready draft per test (each call makes a new idempotency key and quote id).
  const asV1 = (ready: OrderDraft = readyDraft(T0)) =>
    ({ ...JSON.parse(JSON.stringify(ready)), version: 1 }) as Record<string, unknown> & {
      quote: { lines: Record<string, unknown> } | null;
    };

  it("GH-10-D1 a stored v1 draft loads as v2 with the same addresses, parcels and choices", () => {
    const ready = readyDraft(T0);
    store.set(DRAFT_KEY, JSON.stringify(asV1(ready)));
    const loaded = loadDraft(T0);
    expect(loaded).not.toBeNull();
    expect(loaded?.version).toBe(2);
    expect(loaded?.sender).toEqual(ready.sender);
    expect(loaded?.recipient).toEqual(ready.recipient);
    expect(loaded?.parcel).toEqual(ready.parcel);
    expect(loaded?.service).toEqual(ready.service);
    expect(loaded?.payment).toEqual(ready.payment);
    expect(loaded?.idempotencyKey).toBe(ready.idempotencyKey);
    expect(JSON.parse(store.get(DRAFT_KEY)!).version).toBe(2);
  });

  it("GH-10-D2 a draft missing one price line is kept, its quote dropped so W14 prices it again", () => {
    const ready = readyDraft(T0);
    const stored = asV1(ready);
    expect(stored.quote).not.toBeNull();
    delete stored.quote!.lines.stamp;
    store.set(DRAFT_KEY, JSON.stringify({ ...stored, version: 2 }));
    const loaded = loadDraft(T0);
    expect(loaded).not.toBeNull();
    expect(loaded?.sender).toEqual(ready.sender);
    expect(loaded?.parcel).toEqual(ready.parcel);
    expect(loaded?.quote).toBeNull();
    expect(loaded?.acceptedQuoteId).toBeNull();
    expect(loaded?.previousTotalMillimes).toBeNull();
  });

  it("GH-10-D3 a complete quote survives the migration unchanged", () => {
    const ready = readyDraft(T0);
    store.set(DRAFT_KEY, JSON.stringify(asV1(ready)));
    expect(loadDraft(T0)?.quote).toEqual(ready.quote);
  });

  it("GH-10-D4 an unknown price line key is refused and the draft is cleared", () => {
    const stored = asV1();
    stored.quote!.lines.teleport = { unitMillimes: 1, count: 1, totalMillimes: 1 };
    store.set(DRAFT_KEY, JSON.stringify({ ...stored, version: 2 }));
    expect(loadDraft(T0)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("GH-10-D5 an unknown version is still cleared", () => {
    store.set(DRAFT_KEY, JSON.stringify({ ...asV1(), version: 3 }));
    expect(loadDraft(T0)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("GH-10-D6 a PR 1b draft (weightKg, version 1) still migrates to v2", () => {
    const old = asV1() as unknown as { parcel: Record<string, unknown> };
    const { weights, packaging, ...rest } = old.parcel;
    void weights;
    void packaging;
    old.parcel = { ...rest, count: "1", weightKg: "2,5" };
    store.set(DRAFT_KEY, JSON.stringify(old));
    const loaded = loadDraft(T0);
    expect(loaded?.version).toBe(2);
    expect(loaded?.parcel.weights).toEqual(["2,5"]);
  });

  // RV-35: a lost submit must stay retryable. A quote with a pending submit is never dropped, even
  // when it lacks a price line, because the fingerprint (and the stored body) were made from it.
  it.each([
    ["without a stored body", undefined],
    ["with a stored body", '{"sent":"as-is"}'],
  ])("GH-10-D7 a pending submit %s keeps its quote when a price line is missing", (_name, body) => {
    const ready = readyDraft(T0);
    const stored = asV1(ready);
    delete stored.quote!.lines.stamp;
    const pending = body === undefined ? { fingerprint: "fp" } : { fingerprint: "fp", body };
    store.set(
      DRAFT_KEY,
      JSON.stringify({
        ...stored,
        pendingSubmit: pending,
        submitAttemptedAt: T0,
        acceptedQuoteId: ready.quote!.id,
        previousTotalMillimes: 1234,
      }),
    );
    const loaded = loadDraft(T0);
    expect(loaded?.version).toBe(2);
    expect(loaded?.pendingSubmit).toEqual(pending);
    expect(loaded?.quote).toEqual(stored.quote);
    expect(loaded?.quote?.totalMillimes).toBe(ready.quote!.totalMillimes);
    expect(loaded?.acceptedQuoteId).toBe(ready.quote!.id);
    expect(loaded?.previousTotalMillimes).toBe(1234);
  });
});

describe("R504 R505 a draft whose API quote lacks the announced fees (saved before RA3)", () => {
  const before = () => {
    const stored = JSON.parse(JSON.stringify(apiReadyDraft(T0))) as OrderDraft;
    delete stored.quote!.api!.announcedFees;
    return stored;
  };

  it("keeps what was typed and drops the quote, so a new one is asked", () => {
    const stored = before();
    store.set(DRAFT_KEY, JSON.stringify(stored));
    const loaded = loadDraft(T0);
    expect(loaded?.sender).toEqual(stored.sender);
    expect(loaded?.parcel).toEqual(stored.parcel);
    expect(loaded?.quote).toBeNull();
    expect(loaded?.acceptedQuoteId).toBeNull();
    expect(loaded?.previousTotalMillimes).toBeNull();
  });

  it("R202: keeps the quote while a submit waits for its answer", () => {
    const stored = { ...before(), pendingSubmit: { fingerprint: "fp" }, submitAttemptedAt: T0 };
    store.set(DRAFT_KEY, JSON.stringify(stored));
    expect(loadDraft(T0)?.quote).toEqual(stored.quote);
  });

  it("reads the fees of a quote that has them", () => {
    const ready = apiReadyDraft(T0);
    store.set(DRAFT_KEY, JSON.stringify(ready));
    expect(loadDraft(T0)?.quote?.api?.announcedFees).toEqual(ready.quote!.api!.announcedFees);
  });
});

describe("D8 ZA3 the code threshold of the quote in a draft", () => {
  const stored = (threshold?: number) => {
    const draft = apiReadyDraft(T0);
    const api = { ...draft.quote!.api!, codeValueThresholdMillimes: threshold };
    store.set(DRAFT_KEY, JSON.stringify({ ...draft, quote: { ...draft.quote!, api } }));
    return loadDraft(T0)?.quote?.api;
  };

  it("is kept when read back", () => {
    expect(stored(20_000)?.codeValueThresholdMillimes).toBe(20_000);
  });

  it("keeps a quote saved before it: it was made with none", () => {
    expect(stored()).toBeDefined();
    expect(stored()?.codeValueThresholdMillimes).toBeUndefined();
  });
});

describe("order draft (CMD-07)", () => {
  it("keeps everything under one key", () => {
    saveDraft(emptyDraft(T0), T0);
    expect([...store.keys()]).toEqual([DRAFT_KEY]);
  });

  it("is kept 24 h after the last edit, and each edit restarts the window", () => {
    expect(DRAFT_RETENTION_MS).toBe(24 * 3_600_000);
    saveDraft(emptyDraft(T0), T0);
    expect(loadDraft(T0 + DRAFT_RETENTION_MS - 1)).not.toBeNull();
    updateDraft((draft) => draft, T0 + 60_000);
    expect(loadDraft(T0 + DRAFT_RETENTION_MS + 30_000)).not.toBeNull();
    expect(loadDraft(T0 + 60_000 + DRAFT_RETENTION_MS)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false); // an expired draft is deleted on read
  });

  it("stops extending once a submit was attempted", () => {
    const draft = saveDraft({ ...emptyDraft(T0), submitAttemptedAt: T0 }, T0);
    const frozen = draft.expiresAt;
    const later = updateDraft((d) => d, T0 + 3_600_000);
    expect(later.expiresAt).toBe(frozen);
  });

  it("reads corrupted JSON, an unknown version or broken storage as an empty draft", () => {
    store.set(DRAFT_KEY, "{not json");
    expect(loadDraft(T0)).toBeNull();
    store.set(DRAFT_KEY, JSON.stringify({ ...emptyDraft(T0), version: 99 }));
    expect(loadDraft(T0)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false);

    useBrokenStorage();
    expect(loadDraft(T0)).toBeNull();
    expect(() => saveDraft(emptyDraft(T0), T0)).not.toThrow();
    expect(() => clearDraft()).not.toThrow();
  });

  it("reads a draft with the right version but a broken shape as empty, and deletes it", () => {
    const base = { version: 2, expiresAt: T0 + 60_000, idempotencyKey: "k" };
    const broken = [
      { ...base, sender: null, recipient: null, parcel: null, service: null },
      { ...base, sender: {}, recipient: {}, parcel: {}, service: {} },
      { ...emptyDraft(T0), sender: { ...emptyDraft(T0).sender, address: "x" } },
      { ...emptyDraft(T0), parcel: { ...emptyDraft(T0).parcel, declaredValueMillimes: "1e3" } },
      { ...emptyDraft(T0), parcel: { ...emptyDraft(T0).parcel, declaredValueInvalid: "yes" } },
      { ...emptyDraft(T0), service: { code: "teleport", slot: null } },
      { ...emptyDraft(T0), quote: "free" },
      { ...emptyDraft(T0), payment: "card" },
    ];
    for (const value of broken) {
      store.set(DRAFT_KEY, JSON.stringify(value));
      expect(loadDraft(T0)).toBeNull();
      expect(store.has(DRAFT_KEY)).toBe(false);
    }
    const ready = readyDraft(T0);
    store.set(DRAFT_KEY, JSON.stringify(ready));
    expect(loadDraft(T0)).toEqual(ready);
  });

  it("is cleared after the order", () => {
    saveDraft(emptyDraft(T0), T0);
    clearDraft();
    expect(loadDraft(T0)).toBeNull();
  });
});

describe("home 'Voir le prix' seeds the draft", () => {
  it("replaces typed addresses and clears their confirmed state and zone", () => {
    updateDraft(
      (draft) => ({
        ...draft,
        sender: {
          ...draft.sender,
          address: {
            text: "Rue Ibn Khaldoun",
            confirmed: true,
            pin: null,
            zone: { status: "out-of-zone" },
            landmark: "",
          },
        },
      }),
      T0,
    );
    const draft = seedFromHome("Avenue Habib Bourguiba", "", T0);
    expect(draft.sender.address).toMatchObject({
      text: "Avenue Habib Bourguiba",
      confirmed: false,
      zone: null,
    });
    expect(draft.recipient.address.text).toBe("");
  });

  it("keeps the draft's address when the home field is empty", () => {
    updateDraft(
      (draft) => ({
        ...draft,
        recipient: {
          ...draft.recipient,
          address: {
            text: "Rue Ibn Khaldoun",
            confirmed: true,
            pin: null,
            zone: null,
            landmark: "",
          },
        },
      }),
      T0,
    );
    expect(seedFromHome("", "  ", T0).recipient.address).toMatchObject({
      text: "Rue Ibn Khaldoun",
      confirmed: true,
    });
  });
});

describe("GH-164 the home form hands over the délégation", () => {
  const ZONE = "11111111-1111-4111-8111-111111111111";

  it("keeps the picked délégation, confirmed with a street, and no zone answer", () => {
    const draft = seedFromHome(
      { text: " 12 rue des Orangers ", zoneId: ZONE },
      { text: "ab", zoneId: ZONE },
      T0,
    );
    expect(draft.sender.address).toEqual({
      text: "12 rue des Orangers",
      zoneId: ZONE,
      confirmed: true,
      pin: null,
      zone: null,
      landmark: "",
    });
    // Two characters are no street yet: W12 asks for it, with the délégation already picked.
    expect(draft.recipient.address).toMatchObject({ zoneId: ZONE, confirmed: false });
  });

  it("a délégation alone replaces the old street, an empty side keeps the draft's", () => {
    updateDraft(
      (draft) => ({
        ...draft,
        sender: {
          ...draft.sender,
          address: { ...draft.sender.address, text: "Rue Ibn Khaldoun", landmark: "Porte bleue" },
        },
        recipient: {
          ...draft.recipient,
          address: { ...draft.recipient.address, text: "Rue de Marseille" },
        },
      }),
      T0,
    );
    const draft = seedFromHome({ text: "", zoneId: ZONE }, { text: "" }, T0);
    expect(draft.sender.address).toMatchObject({
      text: "",
      zoneId: ZONE,
      confirmed: false,
      landmark: "Porte bleue",
    });
    expect(draft.recipient.address.text).toBe("Rue de Marseille");
  });
});

describe("verified phone", () => {
  it("is cleared when the sender phone changes, kept when it does not", () => {
    const draft = { ...emptyDraft(T0), verifiedPhone: "+21620000000" };
    expect(withSenderPhone(draft, "+216 20 000 000").verifiedPhone).toBe("+21620000000");
    expect(withSenderPhone(draft, "+21620000001").verifiedPhone).toBeNull();
  });
});

describe("a step's edit (two tabs, R202)", () => {
  it("applies to the latest saved draft, not to the copy this tab loaded", () => {
    const shown = saveDraft(emptyDraft(T0), T0);
    updateDraft((draft) => ({ ...draft, termsAccepted: true }), T0 + 1);
    const next = editDraft(shown.idempotencyKey, (draft) => ({ ...draft, payment: "cashPickup" }));
    expect(next).toMatchObject({ termsAccepted: true, payment: "cashPickup" });
    expect(loadDraft()).toMatchObject({ termsAccepted: true, payment: "cashPickup" });
  });

  it("refuses a draft that was cleared or replaced elsewhere, and never restores it", () => {
    const shown = saveDraft(emptyDraft(T0), T0);
    clearDraft();
    expect(
      editDraft(shown.idempotencyKey, (draft) => ({ ...draft, payment: "cashPickup" })),
    ).toBeNull();
    expect(loadDraft()).toBeNull();
    saveDraft(emptyDraft(T0), T0);
    expect(editDraft(shown.idempotencyKey, (draft) => draft)).toBeNull();
  });

  it("refuses edits while an answer is pending, so the expiry freeze stays", () => {
    const pending = saveDraft(
      { ...emptyDraft(T0), submitAttemptedAt: T0, pendingSubmit: { fingerprint: "x" } },
      T0,
    );
    const later = T0 + 3_600_000;
    expect(
      editDraft(pending.idempotencyKey, (draft) => ({ ...draft, pendingSubmit: null }), later),
    ).toBeNull();
    expect(loadDraft(later)).toEqual(pending);
  });
});

// GH-143 (CMD-07): an expired session locks the draft to its account for 30 minutes.
describe("GH-143: a locked draft", () => {
  const MIN = 60_000;
  const BODY = '{"recipient":{"name":"Amel B."},"phone_check_id":"pc-1"}';
  const lostDraft = (): OrderDraft => ({
    ...readyDraft(T0),
    submitAttemptedAt: T0,
    pendingSubmit: { fingerprint: "f1", body: BODY },
  });
  const locked = (draft: OrderDraft = lostDraft()): OrderDraft => {
    const saved = saveDraft(draft, T0);
    lockDraft("acc-1", T0);
    return saved;
  };

  it("is hidden from every reader, and stays in the same key", () => {
    const saved = locked();
    expect(loadDraft(T0)).toBeNull();
    expect(editDraft(saved.idempotencyKey, (d) => d, T0)).toBeNull();
    expect(isDraftLocked(undefined, T0)).toBe(true);
    expect(isDraftLocked(saved.idempotencyKey, T0)).toBe(true);
    expect(isDraftLocked("another-key", T0)).toBe(false);
    expect([...store.keys()]).toEqual([DRAFT_KEY]);
  });

  it("comes back to the same account after 29 minutes: same key, same bytes (R202)", () => {
    const saved = locked();
    unlockDraft("acc-1", T0 + 29 * MIN);
    const back = loadDraft(T0 + 29 * MIN);
    expect(back).toEqual(saved);
    expect(back?.idempotencyKey).toBe(saved.idempotencyKey);
    expect(back?.pendingSubmit?.body).toBe(BODY);
  });

  it.each([
    ["30 min", 30 * MIN],
    ["30 min + 1 s", 30 * MIN + 1000],
  ])("is deleted by a read after %s", (_label, later) => {
    locked();
    expect(loadDraft(T0 + later)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("is deleted when its own account comes back too late", () => {
    locked();
    unlockDraft("acc-1", T0 + 30 * MIN + 1000);
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("is deleted when another account signs in", () => {
    locked();
    unlockDraft("acc-2", T0 + MIN);
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("is not extended by a second lock", () => {
    locked();
    lockDraft("acc-2", T0 + 20 * MIN);
    expect(loadDraft(T0 + 30 * MIN)).toBeNull();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("still ends at the 24 h expiry", () => {
    const old = saveDraft(emptyDraft(T0), T0);
    const almost = old.expiresAt - MIN;
    lockDraft("acc-1", almost);
    unlockDraft("acc-1", old.expiresAt);
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("is never written back by a tab that holds it", () => {
    const saved = locked();
    const before = store.get(DRAFT_KEY);
    saveDraft({ ...saved, termsAccepted: false }, T0 + MIN);
    expect(store.get(DRAFT_KEY)).toBe(before);
  });

  it("is replaced, never merged, by a new order", () => {
    locked();
    const next = updateDraft((d) => ({ ...d, sender: { ...d.sender, name: "Sami T." } }), T0 + MIN);
    expect(loadDraft(T0 + MIN)).toEqual(next);
    expect(store.get(DRAFT_KEY)).not.toContain("Amel B.");
    unlockDraft("acc-1", T0 + 2 * MIN);
    expect(loadDraft(T0 + 2 * MIN)).toEqual(next);
  });

  it("is kept when a new order changes nothing (opening a step, an empty home form)", () => {
    locked();
    const before = store.get(DRAFT_KEY);
    const empty = emptyDraft(T0);
    // The same values in new objects, as a form hands them back.
    expect(startDraft(empty, (d) => ({ ...d, sender: { ...d.sender } }), T0 + MIN)).toBe(empty);
    seedFromHome("  ", "", T0 + MIN);
    expect(store.get(DRAFT_KEY)).toBe(before);
  });

  it("is not removed by Annuler on the empty form, nor by its own stale tab (S1)", () => {
    const saved = locked();
    const before = store.get(DRAFT_KEY);
    clearDraft(emptyDraft(T0).idempotencyKey, T0 + MIN);
    clearDraft(saved.idempotencyKey, T0 + MIN);
    expect(store.get(DRAFT_KEY)).toBe(before);
  });

  it("clearDraft with a key removes only that attempt's draft (S1, M2)", () => {
    const saved = saveDraft(readyDraft(T0), T0);
    clearDraft("another-key", T0);
    expect(loadDraft(T0)).toEqual(saved);
    clearDraft(saved.idempotencyKey, T0);
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it.each([[{}], [{ userId: "acc-1" }], [{ until: T0 + MIN }], ["acc-1"], [null]])(
    "with a broken lock %j is deleted",
    (lock) => {
      store.set(DRAFT_KEY, JSON.stringify({ ...lostDraft(), lock }));
      expect(loadDraft(T0)).toBeNull();
      expect(store.has(DRAFT_KEY)).toBe(false);
    },
  );
});
