import { describe, expect, it } from "vitest";
import {
  campaignRefusalOf,
  campaignRefusalField,
  canApproveCampaign,
  canPrepareCampaign,
  canStopCampaign,
  daysOpen,
  emailDays,
  emptyCampaignForm,
  isDirty,
  waitsForHours,
  parseCampaignForm,
  totalOf,
  wayOutSite,
  type CampaignForm,
} from "./campaigns";

// BO-18 (YB1): the rules of the campaign screens. Every date is given: nothing depends on the day the tests run.

const TODAY = "2030-03-10";
const form = (over: Partial<CampaignForm> = {}): CampaignForm => ({
  ...emptyCampaignForm(),
  name: " Fête du printemps ",
  sms: true,
  smsText: { fr: "Bonjour", ar: "مرحبا", en: "Hello" },
  startsOn: TODAY,
  endsOn: "2030-03-12",
  ...over,
});

describe("BO-18 roles", () => {
  it("operations and admin prepare; management approves; all three stop", () => {
    expect(canPrepareCampaign("operations")).toBe(true);
    expect(canPrepareCampaign("management")).toBe(false);
    expect(canApproveCampaign("management")).toBe(true);
    expect(canApproveCampaign("admin")).toBe(false);
    for (const role of ["management", "operations", "admin"] as const)
      expect(canStopCampaign(role)).toBe(true);
    expect(canStopCampaign("agent")).toBe(false);
  });
});

describe("BO-18 parseCampaignForm", () => {
  it("makes the body of the contract: a channel switched off is null, the name is trimmed", () => {
    expect(parseCampaignForm(form(), TODAY)).toEqual({
      ok: true,
      body: {
        name: "Fête du printemps",
        audience: "all",
        sms: { fr: "Bonjour", ar: "مرحبا", en: "Hello" },
        email: null,
        starts_on: TODAY,
        ends_on: "2030-03-12",
      },
    });
  });
  it("asks for at least one channel", () => {
    expect(parseCampaignForm(form({ sms: false }), TODAY)).toEqual({
      ok: false,
      errors: { channels: "channel" },
    });
  });
  it("asks for every language of a channel that is on, and only of those", () => {
    const parsed = parseCampaignForm(
      form({ email: true, smsText: { fr: "a", ar: " ", en: "c" } }),
      TODAY,
    );
    expect(parsed.ok ? [] : Object.keys(parsed.errors)).toEqual([
      "sms.ar",
      "subject.fr",
      "body.fr",
      "subject.ar",
      "body.ar",
      "subject.en",
      "body.en",
    ]);
  });
  it("refuses a last day that is past or before the first", () => {
    const past = parseCampaignForm(form({ startsOn: "2030-03-01", endsOn: "2030-03-09" }), TODAY);
    expect(past).toEqual({ ok: false, errors: { endsOn: "past" } });
    const before = parseCampaignForm(form({ startsOn: "2030-03-20", endsOn: "2030-03-19" }), TODAY);
    expect(before).toEqual({ ok: false, errors: { endsOn: "beforeStart" } });
  });
  it("asks for the name and the dates", () => {
    expect(parseCampaignForm(form({ name: "  ", startsOn: "", endsOn: "" }), TODAY)).toEqual({
      ok: false,
      errors: { name: "required", startsOn: "required", endsOn: "required" },
    });
  });
});

describe("BO-18 isDirty", () => {
  it("is false for the untouched form and true after any change", () => {
    expect(isDirty(emptyCampaignForm())).toBe(false);
    expect(isDirty({ ...emptyCampaignForm(), name: "a" })).toBe(true);
    expect(isDirty({ ...emptyCampaignForm(), audience: "merchants" })).toBe(true);
  });
});

describe("BO-18 days and counts", () => {
  it("says on how many days the e-mails leave", () => {
    expect(emailDays(0, 50)).toBe(0);
    expect(emailDays(50, 50)).toBe(1);
    expect(emailDays(51, 50)).toBe(2);
    expect(emailDays(10, 0)).toBeNull();
  });
  it("counts the days still open, both included, from today when the first is past", () => {
    expect(daysOpen("2030-03-10", "2030-03-12", TODAY)).toBe(3);
    expect(daysOpen("2030-03-01", "2030-03-12", TODAY)).toBe(3);
    expect(daysOpen("2030-03-20", "2030-03-20", TODAY)).toBe(1);
    expect(daysOpen("", "2030-03-20", TODAY)).toBeNull();
    expect(daysOpen("2030-03-20", "2030-03-19", TODAY)).toBeNull();
  });
  it("adds up the messages of a channel", () => {
    expect(totalOf({ waiting: 1, sent: 2, failed: 3, skipped: 4 })).toBe(10);
  });
});

describe("BO-18 the site of the way out", () => {
  it("is the variable's value, or a guess that is said to be one", () => {
    expect(wayOutSite("https://app.example")).toEqual({
      site: "https://app.example",
      estimated: false,
    });
    for (const unset of [undefined, ""]) expect(wayOutSite(unset).estimated).toBe(true);
  });
});

describe("BO-18 refusals", () => {
  const body = (code: string, name: string, reason: string) => ({
    error: { code, fields: [{ name, reason }] },
  });
  it.each([
    [422, body("RULE_REFUSED", "ends_on", "pastDate"), "pastDate"],
    [422, body("RULE_REFUSED", "ends_on", "invalid"), "endsInvalid"],
    [409, body("STATE_CONFLICT", "status", "notDraft"), "notDraft"],
    [409, body("STATE_CONFLICT", "status", "alreadyStopped"), "alreadyStopped"],
    [409, body("STATE_CONFLICT", "status", "alreadyOver"), "alreadyOver"],
    [409, body("KEY_REUSED", "", ""), "keyReused"],
    [403, body("SAME_ACTOR", "", "preparedBySelf"), "preparedBySelf"],
    [403, body("ACCESS_DENIED", "", ""), "forbidden"],
    [404, {}, "notFound"],
    [400, body("VALIDATION_FAILED", "sms", "required"), "invalid"],
    [500, {}, null],
  ] as const)("%i is %s", (status, answer, refusal) => {
    expect(campaignRefusalOf(status, answer)).toBe(refusal);
  });
  it("puts the refusals about the last day on its field", () => {
    expect(campaignRefusalField("pastDate")).toBe("endsOn");
    expect(campaignRefusalField("endsInvalid")).toBe("endsOn");
    expect(campaignRefusalField("notDraft")).toBeNull();
  });
});

describe("YB1 sending, with nothing sent, outside the hours", () => {
  const none = { waiting: 5, sent: 0, failed: 0, skipped: 0 };
  const campaign = {
    state: "sending" as const,
    sms_counts: none,
    email_counts: none,
    ends_on: "2026-12-10",
  };
  const night = new Date("2026-12-09T23:50:00Z"); // 00:50 in Tunis
  it("waits for the hours, and not once something left or inside them", () => {
    expect(waitsForHours(campaign, night)).toBe(true);
    expect(waitsForHours(campaign, new Date("2026-12-10T10:00:00Z"))).toBe(false);
    expect(waitsForHours({ ...campaign, sms_counts: { ...none, sent: 1 } }, night)).toBe(false);
    expect(waitsForHours({ ...campaign, state: "scheduled" as const }, night)).toBe(false);
  });
  it("does not promise a start after the last hour of the last day", () => {
    expect(waitsForHours(campaign, new Date("2026-12-10T17:30:00Z"))).toBe(false);
    expect(waitsForHours(campaign, new Date("2026-12-09T17:30:00Z"))).toBe(true);
  });
});
