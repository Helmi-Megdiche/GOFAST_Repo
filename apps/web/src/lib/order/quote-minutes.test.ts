import { describe, expect, it } from "vitest";
import { quoteMinutes } from "./quote-minutes";

describe("R205 the minutes a price is guaranteed, from the quote itself", () => {
  it.each([15, 20])("%i minutes", (minutes) => {
    const quotedAt = "2026-11-04T08:30:00.000Z";
    const expiresAt = new Date(Date.parse(quotedAt) + minutes * 60_000).toISOString();
    expect(quoteMinutes({ quotedAt, expiresAt })).toBe(minutes);
  });
});
