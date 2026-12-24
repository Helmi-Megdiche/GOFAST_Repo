import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { loadDraft, seedFromSimulator, updateDraft } from "./draft";
import { redirectFor } from "./steps";

const T0 = Date.parse("2026-11-04T08:30:00Z");
const DEPARTURE = "11111111-1111-4111-8111-111111111111";
const ARRIVAL = "22222222-2222-4222-8222-222222222222";
const choice = {
  departureZoneId: DEPARTURE,
  arrivalZoneId: ARRIVAL,
  parcelType: "medium",
  weight: "2,5",
  service: "express",
} as const;

describe("FE-10 the simulator hands its choices to the order draft", () => {
  beforeEach(() => useMemoryStorage());

  it("FE-10 puts both délégations, the parcel and the offer; nothing is marked confirmed", () => {
    const draft = seedFromSimulator(choice, T0);
    for (const [address, zoneId] of [
      [draft.sender.address, DEPARTURE],
      [draft.recipient.address, ARRIVAL],
    ] as const) {
      expect(address).toMatchObject({ zoneId, text: "", confirmed: false, zone: null });
    }
    expect(draft.parcel).toMatchObject({ type: "medium", count: "1", weights: ["2,5"] });
    expect(draft.service).toEqual({ code: "express", slot: null });
    expect(draft.quote).toBeNull();
    expect(draft.acceptedQuoteId).toBeNull();
    expect(loadDraft(T0)).toEqual(draft);
    // The order starts at the first step: the street, the person and the slot are still asked.
    expect(redirectFor(draft, "service", T0)).toBe("sender");
  });

  it("FE-10 keeps the street of the same délégation and drops that of another one", () => {
    updateDraft(
      (draft) => ({
        ...draft,
        sender: {
          ...draft.sender,
          name: "Nour H.",
          address: {
            ...draft.sender.address,
            text: "12 rue des Orangers",
            zoneId: DEPARTURE,
            confirmed: true,
          },
        },
        recipient: {
          ...draft.recipient,
          address: {
            ...draft.recipient.address,
            text: "Rue Ibn Khaldoun",
            zoneId: DEPARTURE,
            confirmed: true,
            zone: { status: "in-zone", services: ["express"], zone: DEPARTURE },
          },
        },
      }),
      T0,
    );
    const draft = seedFromSimulator(choice, T0);
    expect(draft.sender.name).toBe("Nour H.");
    expect(draft.sender.address).toMatchObject({ text: "12 rue des Orangers", confirmed: true });
    expect(draft.recipient.address).toMatchObject({
      text: "",
      zoneId: ARRIVAL,
      confirmed: false,
      zone: null,
    });
  });

  it("FE-10 changes nothing while an order waits for its answer (R202)", () => {
    const waiting = updateDraft(
      (draft) => ({ ...draft, submitAttemptedAt: T0, pendingSubmit: { fingerprint: "f" } }),
      T0,
    );
    expect(seedFromSimulator(choice, T0)).toEqual(waiting);
  });
});
