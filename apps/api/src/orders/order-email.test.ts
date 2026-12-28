import { describe, expect, it } from "vitest";
import { orderEmail } from "./order-email.ts";

// CMD-06 (CLX1): the confirmation e-mail. The address may be unverified (#213): it holds the tracking number and a link, nothing else.
const WEB = "https://gofast.example";

describe("CMD-06: order confirmation e-mail", () => {
  it.each([
    ["fr", "enregistrée"],
    ["ar", "تم تسجيل"],
    ["en", "recorded"],
  ])("R904 R209: %s says the order is recorded, with its number and the link", (locale, word) => {
    const { subject, text } = orderEmail(locale, "FG-TEST-0001", WEB);
    expect(subject).toContain("FG-TEST-0001");
    expect(subject).toContain(word);
    expect(text).toContain("FG-TEST-0001");
    expect(text).toContain(`${WEB}/${locale}/commander/confirmation?n=FG-TEST-0001&from=email`);
    expect(text).toMatch(/Apex Express Delivery$/);
    expect(`${subject}${text}`).not.toMatch(/\{|\+216|TND|confirmée/);
  });

  it("R904: an unknown language falls back to French", () => {
    expect(orderEmail("de", "FG-TEST-0001", WEB).text).toContain("/fr/commander/");
  });
});
