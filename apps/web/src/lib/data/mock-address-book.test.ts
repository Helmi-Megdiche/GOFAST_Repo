import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { findById, sessionFor } from "./accounts";
import { createMockAddressBook } from "./mock-adapters";

/**
 * GH-20 (20-e): the mock adapter of the address book behind AddressBookPort. Same results as the api
 * adapter (BookResult), and no web-side dedup of recipients for the book screen (the api has none:
 * two entries with one phone are two rows). The order-flow save in orders.ts keeps its dedup.
 */

const sami = sessionFor(findById("acc-customer")!);
const karim = sessionFor(findById("acc-customer-other")!);
const recipient = {
  name: "Sami Test",
  phone: "+21620111222",
  address: "3 Rue Ibn Khaldoun",
  landmark: "2e étage",
};

beforeEach(() => useMemoryStorage());

function ok<T>(result: { status: string; value?: T }): T {
  if (result.status !== "ok") throw new Error(`not ok: ${result.status}`);
  return result.value as T;
}

describe("mock address book port", () => {
  it("is the mock kind", () => {
    expect(createMockAddressBook().kind).toBe("mock");
  });

  it("adds, lists, edits and removes an address (BookResult)", async () => {
    const book = createMockAddressBook();
    const added = ok(
      await book.createAddress(sami, {
        label: "Bureau",
        text: "Avenue Habib Bourguiba",
        landmark: "",
      }),
    );
    expect((await book.list(sami)).addresses).toEqual([added]);
    const edited = ok(
      await book.updateAddress(sami, added.id, {
        label: "Maison",
        text: "Avenue Habib Bourguiba",
        landmark: "Poste",
      }),
    );
    expect(edited).toMatchObject({ id: added.id, label: "Maison", landmark: "Poste" });
    expect(await book.deleteAddress(sami, added.id)).toEqual({ status: "ok", value: null });
    expect((await book.list(sami)).addresses).toEqual([]);
  });

  it("another account's row, or a removed one, is notFound", async () => {
    const book = createMockAddressBook();
    const added = ok(await book.createAddress(sami, { label: "A", text: "Rue X", landmark: "" }));
    const input = { label: "B", text: "Rue Y", landmark: "" };
    expect(await book.updateAddress(karim, added.id, input)).toEqual({ status: "notFound" });
    expect(await book.deleteAddress(karim, added.id)).toEqual({ status: "notFound" });
    await book.deleteAddress(sami, added.id);
    expect(await book.deleteAddress(sami, added.id)).toEqual({ status: "notFound" });
    expect(await book.updateAddress(sami, added.id, input)).toEqual({ status: "notFound" });
  });

  it("an empty label or text is invalid with the field names", async () => {
    const book = createMockAddressBook();
    expect(await book.createAddress(sami, { label: " ", text: "", landmark: "" })).toEqual({
      status: "invalid",
      fields: ["label", "text"],
    });
  });

  it("recipients: no dedup on the book screen, two same-phone entries are two rows", async () => {
    const book = createMockAddressBook();
    ok(await book.createRecipient(sami, { ...recipient, locale: "fr" }));
    ok(await book.createRecipient(sami, { ...recipient, name: "Autre", locale: "fr" }));
    expect((await book.list(sami)).recipients).toHaveLength(2);
  });

  it("recipients: a bad phone is invalid on phone; update keeps the stored language", async () => {
    const book = createMockAddressBook();
    expect(await book.createRecipient(sami, { ...recipient, phone: "12" })).toEqual({
      status: "invalid",
      fields: ["phone"],
    });
    const added = ok(await book.createRecipient(sami, { ...recipient, locale: "ar" }));
    const edited = ok(
      await book.updateRecipient(sami, added.id, { ...recipient, name: "Sami Nouveau" }),
    );
    expect(edited).toMatchObject({ id: added.id, name: "Sami Nouveau", locale: "ar" });
    const changed = ok(await book.updateRecipient(sami, added.id, { ...recipient, locale: "en" }));
    expect(changed.locale).toBe("en");
    expect(await book.updateRecipient(karim, added.id, recipient)).toEqual({ status: "notFound" });
    expect(await book.deleteRecipient(karim, added.id)).toEqual({ status: "notFound" });
    expect(await book.deleteRecipient(sami, added.id)).toEqual({ status: "ok", value: null });
  });
});
