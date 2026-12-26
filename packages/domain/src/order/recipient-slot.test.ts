import { describe, expect, it } from "vitest";
import { recipientSlotOffer, type RecipientSlotSettings } from "./recipient-slot";

// The PROVISIONAL values of reponses-gofast.md (R503 windows, 24 h, D2 48 h), copied: the rule takes them as arguments.
const S: RecipientSlotSettings = {
  answerDelayHours: 24,
  depotKeepingHours: 48,
  attemptsMax: 2,
  windows: [
    { start: "08:00", end: "10:00" },
    { start: "10:00", end: "12:00" },
    { start: "12:00", end: "14:00" },
    { start: "14:00", end: "16:00" },
    { start: "16:00", end: "20:00" },
  ],
};
// 10 Nov 2026, 15:00 in Tunis (UTC+1) = 14:00Z
const FAIL = "2026-11-10T14:00:00.000Z";
const at = (iso: string) => Date.parse(iso);

describe("SUI-03 R503 recipientSlotOffer", () => {
  it("ZA3 D2: with the least keeping time (24 h), a failure at any hour leaves a window to offer", () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const failed = Date.parse("2026-11-10T00:00:00Z") + hour * 3_600_000;
      const offer = recipientSlotOffer(
        [{ attempts: 1, lastFailureAt: new Date(failed).toISOString() }],
        failed + 60_000,
        { ...S, answerDelayHours: 1, depotKeepingHours: 24 },
      );
      expect(offer?.windows.length, `failure at ${hour} h UTC`).toBeGreaterThan(0);
    }
  });

  it("lists the windows after now, up to the keeping time, earliest first, with the answer limit", () => {
    const o = recipientSlotOffer(
      [{ attempts: 1, lastFailureAt: FAIL }],
      at("2026-11-10T14:30:00Z"),
      S,
    )!;
    expect(o.answerBy).toBe("2026-11-11T14:00:00.000Z");
    expect(o.windows[0]).toEqual({
      startAt: "2026-11-10T15:00:00.000Z",
      endAt: "2026-11-10T19:00:00.000Z",
    }); // 16-20 Tunis
    expect(o.windows.length).toBe(1 + 5 + 3); // today 16-20, tomorrow 5, day after until 15:00 Tunis: 08-10, 10-12, 12-14
    expect(o.windows.at(-1)).toEqual({
      startAt: "2026-11-12T11:00:00.000Z",
      endAt: "2026-11-12T13:00:00.000Z",
    });
    expect([...o.windows].sort((a, b) => a.startAt.localeCompare(b.startAt))).toEqual(o.windows);
  });
  it("is null once the answer delay has passed, and at the exact limit", () => {
    expect(
      recipientSlotOffer([{ attempts: 1, lastFailureAt: FAIL }], at("2026-11-11T14:00:00Z"), S),
    ).toBeNull();
    expect(
      recipientSlotOffer([{ attempts: 1, lastFailureAt: FAIL }], at("2026-11-11T13:59:59Z"), S),
    ).not.toBeNull();
  });
  it("skips a parcel with no try left (R501) and is null when none is left", () => {
    expect(
      recipientSlotOffer([{ attempts: 2, lastFailureAt: FAIL }], at("2026-11-10T14:30:00Z"), S),
    ).toBeNull();
    expect(recipientSlotOffer([], at("2026-11-10T14:30:00Z"), S)).toBeNull();
    const o = recipientSlotOffer(
      [
        { attempts: 2, lastFailureAt: "2026-11-09T10:00:00Z" },
        { attempts: 1, lastFailureAt: FAIL },
      ],
      at("2026-11-10T14:30:00Z"),
      S,
    )!;
    expect(o.answerBy).toBe("2026-11-11T14:00:00.000Z");
  });
  it.each([1, 3])("R501 attemptsMax %i decides which parcels have a try left", (attemptsMax) => {
    const offer = (attempts: number) =>
      recipientSlotOffer([{ attempts, lastFailureAt: FAIL }], at("2026-11-10T14:30:00Z"), {
        ...S,
        attemptsMax,
      });
    expect(offer(attemptsMax - 1)).not.toBeNull();
    expect(offer(attemptsMax)).toBeNull();
  });
  it("several parcels: answer limit from the latest failure, windows end by the earliest + keeping time", () => {
    const o = recipientSlotOffer(
      [
        { attempts: 1, lastFailureAt: "2026-11-10T08:00:00Z" },
        { attempts: 1, lastFailureAt: FAIL },
      ],
      at("2026-11-10T14:30:00Z"),
      S,
    )!;
    expect(o.answerBy).toBe("2026-11-11T14:00:00.000Z");
    expect(o.windows.at(-1)!.endAt <= "2026-11-12T08:00:00.000Z").toBe(true);
  });
  it("is null when no window fits (late evening, short keeping time)", () => {
    expect(
      recipientSlotOffer([{ attempts: 1, lastFailureAt: FAIL }], at("2026-11-10T14:30:00Z"), {
        ...S,
        depotKeepingHours: 1,
      }),
    ).toBeNull();
  });
});
