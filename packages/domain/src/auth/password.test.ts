import { describe, expect, it } from "vitest";
import { COMMON_PASSWORDS } from "./common-passwords";
import { passwordProblem } from "./password";

const listed = COMMON_PASSWORDS.trim().split(/\s+/);

describe("SEC4 R101 the rule of a new password", () => {
  it("SEC4 R101 takes a password nobody would try first", () => {
    for (const ok of [
      "un-mot-de-passe-long",
      "Correct horse 9",
      "كلمة سر طويلة",
      "aaaaaaaaab",
      "abcdefghik",
    ])
      expect([ok, passwordProblem(ok)]).toEqual([ok, null]);
  });

  it("SEC4 R101 keeps the 10 characters, and says too short first", () => {
    expect(passwordProblem("aaaaaaaaa")).toBe("passwordTooShort");
    expect(passwordProblem("")).toBe("passwordTooShort");
  });

  it("SEC4 R101 refuses every password of the common list, whatever its case", () => {
    expect(listed).toHaveLength(1557);
    expect(new Set(listed).size).toBe(listed.length);
    for (const word of listed) {
      expect(word).toBe(word.toLowerCase());
      expect(word.length).toBeGreaterThanOrEqual(10);
      expect([word, passwordProblem(word)]).toEqual([word, "passwordTooEasy"]);
      expect([word, passwordProblem(word.toUpperCase())]).toEqual([word, "passwordTooEasy"]);
    }
  });

  it("SEC4 R101 refuses one character repeated, and a plain run up or down", () => {
    for (const easy of [
      "aaaaaaaaaa",
      "AAAAAaaaaa",
      "...............",
      "😀😀😀😀😀😀😀😀😀😀",
      "1234567890",
      "0123456789",
      "12345678901234",
      "9876543210",
      "abcdefghij",
      "CDEFGHIJKLMN",
      "zyxwvutsrqp",
    ])
      expect([easy, passwordProblem(easy)]).toEqual([easy, "passwordTooEasy"]);
  });

  it("SEC4 R101 refuses the account's own phone, however it is typed, and takes another one", () => {
    const own = { phone: "+21620123987" };
    for (const typed of [
      "+21620123987",
      "0021620123987",
      "+216 20 123 987",
      "21620123987",
      "20 123 987",
    ])
      expect([typed, passwordProblem(typed, own)]).toEqual([typed, "passwordTooEasy"]);
    expect(passwordProblem("+21655123987", own)).toBeNull();
    expect(passwordProblem("+21620123987", { phone: null })).toBeNull();
    expect(passwordProblem("+21620123987", { phone: "20 123 987" })).toBe("passwordTooEasy");
  });

  it("SEC4 R101 refuses the name of the account's own e-mail, and the e-mail itself", () => {
    const own = { email: "Amel.BenSalah@example.tn" };
    for (const typed of ["amel.bensalah", "AMEL.BENSALAH", " amel.bensalah@example.tn "])
      expect([typed, passwordProblem(typed, own)]).toEqual([typed, "passwordTooEasy"]);
    expect(passwordProblem("amel.bensalah.2026!", own)).toBeNull();
    expect(passwordProblem("amel.bensalah", { email: null })).toBeNull();
    expect(passwordProblem("amel.bensalah", { email: "" })).toBeNull();
  });
});
