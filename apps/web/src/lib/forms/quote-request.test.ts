import { describe, expect, it } from "vitest";
import { quoteMessage, quoteRequestSchema, textLimit } from "./quote-request";

const head = ["Demande de devis depuis la page Commerçants.", "Colis par mois : De 50 à 200"];
const values = {
  shop: "Boutique Essai",
  phone: "+216 20 000 000",
  email: "boutique@example.tn",
  volume: "from50to200" as const,
  message: "",
  captchaToken: "ok",
};
/** The first error of each field, which is the one a form shows. */
function errorsOf(over: Partial<Record<keyof typeof values, string>>, max = 100) {
  const issues = quoteRequestSchema(max).safeParse({ ...values, ...over }).error?.issues ?? [];
  const first = new Map<string, string>();
  for (const { path, message } of issues) {
    if (!first.has(path.join("."))) first.set(path.join("."), message);
  }
  return [...first].map(([path, message]) => `${path}:${message}`);
}

describe("FE-11 the merchants' quote request", () => {
  it("FE-11 puts the two header lines, then the visitor's text after a blank line", () => {
    expect(quoteMessage(head, "  Bonjour\nà vous  ")).toBe(`${head.join("\n")}\n\nBonjour\nà vous`);
    expect(quoteMessage(head, "   ")).toBe(head.join("\n"));
  });

  it("FE-11 the longest allowed text still fits the API's 2000 characters", () => {
    const max = textLimit([head, [head[0]!, "x".repeat(60)]]);
    const text = "é".repeat(max);
    // A multipart form sends each line break as two characters.
    const sent = quoteMessage([head[0]!, "x".repeat(60)], text).replaceAll("\n", "\r\n");
    expect([...sent].length).toBeLessThanOrEqual(2000);
    expect([...sent].length).toBeGreaterThan(1990);
  });

  it("FE-11 requires the shop, phone, e-mail, volume and captcha; the text is free", () => {
    expect(errorsOf({})).toEqual([]);
    expect(errorsOf({ shop: " ", phone: "", email: "", volume: "", captchaToken: "" })).toEqual([
      "shop:required",
      "phone:required",
      "email:required",
      "volume:required",
      "captchaToken:captchaRequired",
    ]);
  });

  it("FE-11 limits the text by code points, a line break counting twice", () => {
    expect(errorsOf({ message: "😀".repeat(10) }, 10)).toEqual([]);
    expect(errorsOf({ message: "a".repeat(11) }, 10)).toEqual(["message:messageTooLong"]);
    expect(errorsOf({ message: "abcd\nefghi" }, 10)).toEqual(["message:messageTooLong"]);
    expect(errorsOf({ shop: "a".repeat(101) })).toEqual(["shop:nameTooLong"]);
  });
});
