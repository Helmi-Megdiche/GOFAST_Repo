import QRCode from "qrcode";
import { describe, expect, it } from "vitest";
import { acceptOutcome, formProblems, qrPath, secretGroups, tokenFromHash } from "./invitation";

const answer = (status: number, reason?: string, name?: string, headers = {}) => ({
  status,
  headers: new Headers(headers),
  body: reason ? { error: { fields: [{ name, reason }] } } : undefined,
});

describe("T60 invitation", () => {
  it("reads the token from the hash only, within the contract's length", () => {
    const token = "t".repeat(32);
    expect(tokenFromHash(`#${token}`)).toBe(token);
    for (const bad of ["", "#", "#short", `#${"t".repeat(201)}`])
      expect(tokenFromHash(bad)).toBeNull();
  });
  it("shows the secret in groups of 4", () => {
    expect(secretGroups("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(secretGroups("ABCDEF")).toBe("ABCD EF");
  });
  it("checks the form before any call; SEC4 R101: a new password follows the one rule", async () => {
    const check = (password: string, confirm = password, code = "123456") =>
      formProblems(password, confirm, code, "salma.agent@example.tn");
    expect(await check("", "", "")).toEqual({
      password: "required",
      confirm: undefined,
      code: "codeInvalid",
    });
    expect(await check("un long mot de passe", "un autre")).toEqual({
      password: undefined,
      confirm: "mismatch",
      code: undefined,
    });
    expect(await check("un long mot de passe")).toBeNull();
    expect(await check("abc")).toMatchObject({ password: "passwordTooShort" });
    for (const easy of ["1234567890", "aaaaaaaaaa", "salma.agent"])
      expect(await check(easy), easy).toMatchObject({ password: "passwordTooEasy" });
  });
  it.each([
    [answer(204), { kind: "ok" }],
    [answer(422, "passwordTooShort", "password"), { kind: "passwordTooShort" }],
    [answer(422, "passwordTooEasy", "password"), { kind: "passwordTooEasy" }],
    [answer(422, "invalid", "code"), { kind: "codeInvalid" }],
    [answer(404), { kind: "gone" }],
    [answer(429, undefined, undefined, { "Retry-After": "30" }), { kind: "wait", seconds: 30 }],
    [answer(429), { kind: "wait", seconds: 60 }],
    [answer(500), { kind: "unavailable" }],
    [null, { kind: "unavailable" }],
  ])("%j", (a, expected) => {
    expect(acceptOutcome(a)).toEqual(expected);
  });
  it("draws one square per dark module, with a quiet zone of 4", () => {
    const qr = qrPath("otpauth://totp/x?secret=A");
    const { modules } = QRCode.create("otpauth://totp/x?secret=A", { errorCorrectionLevel: "M" });
    expect(qr.size).toBe(modules.size + 8);
    expect(qr.path.match(/M/g)).toHaveLength([...modules.data].filter(Boolean).length);
  });
});
