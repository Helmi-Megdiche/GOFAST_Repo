import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_APPROVERS,
  CAMPAIGN_READERS,
  CAMPAIGN_WRITERS,
  campaignSms,
  isCampaignSendingHour,
  smsParts,
} from "./campaigns";

// BO-18 (YB1): who may use the campaigns, and how many SMS a text makes.

const gsm = (length: number) => "a".repeat(length);
const ucs = (length: number) => "ê".repeat(length);

describe("BO-18 roles", () => {
  it("management reads and approves; operations and admin read and prepare", () => {
    expect([...CAMPAIGN_READERS]).toEqual(["management", "operations", "admin"]);
    expect([...CAMPAIGN_WRITERS]).toEqual(["operations", "admin"]);
    expect([...CAMPAIGN_APPROVERS]).toEqual(["management"]);
  });
});

describe("BO-18 smsParts (GSM 03.38)", () => {
  it("counts an empty text as no SMS", () => {
    expect(smsParts("")).toEqual({ encoding: "gsm7", units: 0, parts: 0 });
  });
  it.each([
    [1, 1],
    [160, 1],
    [161, 2],
    [306, 2],
    [307, 3],
  ])("7-bit: %i characters make %i SMS", (length, parts) => {
    expect(smsParts(gsm(length))).toEqual({ encoding: "gsm7", units: length, parts });
  });
  it.each([
    [70, 1],
    [71, 2],
    [134, 2],
    [135, 3],
  ])("UCS-2: %i characters make %i SMS", (length, parts) => {
    expect(smsParts(ucs(length))).toEqual({ encoding: "ucs2", units: length, parts });
  });
  it("counts the extension characters twice", () => {
    expect(smsParts("^{}\\[~]|€")).toEqual({ encoding: "gsm7", units: 18, parts: 1 });
    expect(smsParts("€".repeat(81)).parts).toBe(2);
  });
  it("never splits an extension character or a surrogate pair over two parts", () => {
    const cut = `${gsm(152)}€${gsm(152)}`;
    expect(smsParts(cut)).toEqual({ encoding: "gsm7", units: 306, parts: 3 });
    const pair = `${ucs(66)}😀${ucs(66)}`;
    expect(smsParts(pair)).toEqual({ encoding: "ucs2", units: 134, parts: 3 });
    // whole characters on both sides of the cut still fit two parts
    expect(smsParts(`${gsm(151)}€${gsm(153)}`).parts).toBe(2);
    expect(smsParts(`${ucs(65)}😀${ucs(67)}`).parts).toBe(2);
    expect(smsParts("€".repeat(80)).parts).toBe(1);
  });
  it("keeps the accented letters of the GSM alphabet and new lines in 7 bits", () => {
    expect(smsParts("é è à ù ì ò Ç\n@£$¥ ÄÖÑÜ§¿äöñü").encoding).toBe("gsm7");
  });
  it.each(["ç", "ê", "’", "مرحبا", "😀", "\t"])("sends %s as UCS-2", (text) => {
    expect(smsParts(text).encoding).toBe("ucs2");
  });
  it("counts UCS-2 in UTF-16 units", () => {
    expect(smsParts("😀".repeat(36))).toEqual({ encoding: "ucs2", units: 72, parts: 2 });
  });
});

describe("BO-18 campaignSms: the text as it leaves", () => {
  it("puts the way out on a new line, with its link", () => {
    expect(campaignSms("Bonjour", "Stop : {link}", "https://x.example/fr/stop/abc")).toBe(
      "Bonjour\nStop : https://x.example/fr/stop/abc",
    );
  });
});

describe("YB1 the sending hours", () => {
  it("opens at 09:00 and closes at 18:00 in Tunis", () => {
    const at = (utc: string) => isCampaignSendingHour(new Date(`2026-12-10T${utc}:00Z`));
    expect([at("07:59"), at("08:00"), at("16:59"), at("17:00")]).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });
});
