import { describe, expect, it } from "vitest";
import { smsCompanyName, teamInvitationSmsText } from "./team-invitation-sms.ts";

describe("SEC2 PRO-01: the text of the invitation SMS", () => {
  it.each([
    ["Boutique  Yasmine ", "Boutique Yasmine"],
    ["S.A.R.L Test", "S. A. R. L Test"],
    ["Atelier & Fils", "Atelier & Fils"],
    ["متجر الياسمين", "متجر الياسمين"],
    ["Test\nhttps://site.example/a", "Test https site. example a"],
    ["a\u202eb", "a b"],
    ["x".repeat(60), `${"x".repeat(39)}…`],
  ])("SEC2: the company name is one short line without an address: %j", (name, shown) => {
    expect(smsCompanyName(name)).toBe(shown);
  });

  it("SEC2: an unknown language is French, and a name is never read as a pattern", () => {
    const text = teamInvitationSmsText("de", "{link} $&", "https://site.example");
    expect(text).toContain("{link} $&");
    expect(text.endsWith("https://site.example/fr/rejoindre")).toBe(true);
  });
});
