import { describe, expect, it } from "vitest";
import { recipientSmsText } from "./recipient-sms.ts";

describe("SUI-04 R501 recipientSmsText", () => {
  it("SUI-04 R501 the failure SMS invites to pick a window while a try is left, and does not once none is", () => {
    for (const locale of ["fr", "ar", "en"]) {
      const open = recipientSmsText("sms.failed", locale, "FG-1", "https://x/d/t");
      const last = recipientSmsText("sms.failed", locale, "FG-1", "https://x/d/t", true);
      expect(open).not.toBe(last);
      expect(last).toContain("FG-1");
      expect(last).toContain("https://x/d/t");
    }
    expect(recipientSmsText("sms.failed", "en", "FG-1", "L", true)).not.toMatch(/window/i);
    expect(recipientSmsText("sms.failed", "fr", "FG-1", "L", true)).not.toMatch(/créneau/i);
    expect(recipientSmsText("sms.failed", "en", "FG-1", "L")).toMatch(/window/i);
  });
});
