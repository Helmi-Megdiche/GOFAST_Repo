import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { setClock } from "./clock";
import { loadDraft, saveDraft } from "./draft";
import { buildOrderRequest } from "./request";
import { addressDraftFromSaved, seedFromSavedRecipient } from "./saved";
import { readyDraft } from "./test-draft";

const T0 = Date.parse("2026-11-04T08:30:00Z");
const BOOK_ADDRESS_ID = "addr-book-7f3a9c";
const BOOK_RECIPIENT_ID = "rcp-book-91b2e4";

beforeEach(() => {
  useMemoryStorage();
  setClock(() => T0);
});

// RV-24: picking from the book copies the text. The order keeps its own copy and never carries a
// book id, so editing or deleting the entry later cannot change an order already placed.
describe("a saved recipient and address picked in the order flow (RV-24)", () => {
  it("the order request carries a text copy of the entry and no book id", async () => {
    saveDraft(readyDraft(T0), T0);
    const address = await addressDraftFromSaved("Rue Ibn Khaldoun", "Près de la pharmacie");
    await seedFromSavedRecipient({
      id: BOOK_RECIPIENT_ID,
      name: "Karim S.",
      phone: "+21622000110",
      address: "Avenue Habib Bourguiba",
      landmark: "2e étage",
      locale: "ar",
    });
    const draft = loadDraft(T0)!;
    const request = buildOrderRequest(
      { ...draft, sender: { ...draft.sender, address } },
      true,
    );
    expect(request).not.toBeNull();
    expect(request!.recipient).toMatchObject({
      name: "Karim S.",
      phone: "+21622000110",
      address: "Avenue Habib Bourguiba",
      landmark: "2e étage",
      smsLanguage: "ar",
      save: false,
    });
    expect(request!.sender).toMatchObject({
      address: "Rue Ibn Khaldoun",
      landmark: "Près de la pharmacie",
    });
    const body = JSON.stringify(request);
    expect(body).not.toContain(BOOK_RECIPIENT_ID);
    expect(body).not.toContain(BOOK_ADDRESS_ID);
    expect(JSON.stringify(draft)).not.toContain(BOOK_RECIPIENT_ID);
  });
});
