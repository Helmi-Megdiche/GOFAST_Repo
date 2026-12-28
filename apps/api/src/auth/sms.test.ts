import { describe, expect, it } from "vitest";
import { codeText } from "./sms.ts";

describe("BO-04 R102: the SMS of a code", () => {
  it.each(["fr", "ar", "en"])(
    "BO-04 R102: in %s, the phone order's code says to give it to the agent; every other purpose keeps its text",
    (locale) => {
      const order = codeText(locale, "123456", 10, "customerPhone");
      const plain = codeText(locale, "123456", 10, "signUp");
      expect(order).toContain("123456");
      expect(order).toContain("10");
      expect(order).toContain("Apex Delivery");
      expect(order).not.toBe(plain);
      expect(codeText(locale, "123456", 10)).toBe(plain);
      expect(order).not.toMatch(/[{}]/);
    },
  );
});
