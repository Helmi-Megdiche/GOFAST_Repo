import { describe, expect, it } from "vitest";
import type { SavedRecipient } from "@/lib/data/address-book";
import { frequentRecipients } from "./frequent";

const saved = (...names: string[]) => names.map((name) => ({ id: name, name }) as SavedRecipient);
const rows = (...names: string[]) => names.map((recipientName) => ({ recipientName }));
const names = (found: SavedRecipient[]) => found.map((item) => item.name);

describe("APP-02 frequent recipients", () => {
  it("APP-02 puts the most ordered first, matched without case or outer spaces", () => {
    const found = frequentRecipients(
      saved("Karim S.", "Nour H.", "Sami B."),
      rows("Sami B.", " nour h. ", "NOUR H.", "Someone else"),
    );
    expect(names(found)).toEqual(["Nour H.", "Sami B."]);
  });

  it("APP-02 keeps the book's order on a tie, 2 at most", () => {
    expect(names(frequentRecipients(saved("A", "B", "C"), []))).toEqual(["A", "B"]);
    expect(frequentRecipients([], rows("A"))).toEqual([]);
  });
});
