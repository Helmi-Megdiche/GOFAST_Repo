import { describe, expect, it } from "vitest";
import { orderSmsText } from "./order-sms.ts";

// CMD-06: the sender's confirmation SMS.
const WEB = "https://app.apexdelivery.tn";
// GSM 03.38 default alphabet, without the two-septet characters of the extension table
const GSM =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";

describe("CMD-06: the order confirmation SMS", () => {
  it.each(["fr", "en"])("%s fits one SMS of the GSM alphabet", (lang) => {
    const text = orderSmsText(lang, "ABCDEFGHJK", WEB);
    expect(text).toContain("ABCDEFGHJK");
    expect(text).toContain(`${WEB}/${lang}/suivi?n=ABCDEFGHJK`);
    expect([...text].filter((c) => !GSM.includes(c))).toEqual([]);
    expect(text.length).toBeLessThanOrEqual(160);
  });

  it("ar fits two UCS-2 segments", () => {
    const text = orderSmsText("ar", "ABCDEFGHJK", WEB);
    expect(text).toContain(`${WEB}/ar/suivi?n=ABCDEFGHJK`);
    expect(text.length).toBeLessThanOrEqual(134);
  });

  it("an unknown language falls back to French", () => {
    expect(orderSmsText("xx", "A", WEB)).toBe(orderSmsText("fr", "A", WEB));
  });
});
