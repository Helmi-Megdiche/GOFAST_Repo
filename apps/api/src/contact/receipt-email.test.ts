import { describe, expect, it } from "vitest";
import { contactReceiptEmail } from "./receipt-email.ts";

describe("FE-06 R904: the text of the contact receipt", () => {
  it.each([
    ["fr", "Apex Delivery : votre demande T-0042 est enregistrée", "Référence : T-0042"],
    ["ar", "Apex Delivery: تم تسجيل طلبك T-0042", "المرجع: T-0042"],
    ["en", "Apex Delivery: your request T-0042 is registered", "Reference: T-0042"],
  ])(
    "%s: the reference in the subject and the text, no placeholder left",
    (lang, subject, line) => {
      const e = contactReceiptEmail(lang, "T-0042");
      expect([e.lang, e.subject]).toEqual([lang, subject]);
      expect(e.text).toContain(line);
      expect(e.text + e.subject).not.toContain("{");
      expect(e.text).not.toContain("http");
    },
  );

  it.each(["de", "", "toString"])("an unknown language (%j) is fr", (locale) => {
    expect(contactReceiptEmail(locale, "T-0042")).toEqual(contactReceiptEmail("fr", "T-0042"));
  });
});
