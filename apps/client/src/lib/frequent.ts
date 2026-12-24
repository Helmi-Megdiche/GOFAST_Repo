import type { SavedRecipient } from "@/lib/data/address-book";

const key = (name: string) => name.trim().toLowerCase();

/**
 * PROVISIONAL (AC05): the saved recipients with the most orders, 2 at most, ties in the book's order.
 * Orders are matched by name: a row holds no recipient id.
 */
export function frequentRecipients(
  saved: SavedRecipient[],
  rows: readonly { recipientName: string }[],
): SavedRecipient[] {
  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(key(row.recipientName), (counts.get(key(row.recipientName)) ?? 0) + 1);
  const count = (recipient: SavedRecipient) => counts.get(key(recipient.name)) ?? 0;
  return [...saved].sort((a, b) => count(b) - count(a)).slice(0, 2);
}
