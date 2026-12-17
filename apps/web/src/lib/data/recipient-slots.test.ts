import { describe, expect, it } from "vitest";
import { computeSlotOffer, MOCK_R503 } from "./recipient-slots";

const at = (s: string) => Date.parse(s);

describe("R503 mock of the slot offer (the API owns the rule; same provisional values)", () => {
  it("T12 offers the windows of the days between now and the depot limit, earliest first, none in the past", () => {
    // Failure 4 Nov 2026 12:00 Tunis (11:00Z); now 13:10 Tunis (12:10Z).
    const failure = at("2026-11-04T11:00:00Z");
    const offer = computeSlotOffer([failure], at("2026-11-04T12:10:00Z"))!;
    expect(offer.answerByUtc).toBe("2026-11-05T11:00:00.000Z");
    // Today: 14-16 and 16-20 are ahead (13h10 now); the depot keeps the parcel until 6 Nov 12:00 Tunis.
    expect(offer.windows[0]).toEqual({
      startUtc: "2026-11-04T13:00:00.000Z",
      endUtc: "2026-11-04T15:00:00.000Z",
    });
    expect(offer.windows).toHaveLength(2 + 5 + 2); // today 2, tomorrow 5, 6 Nov 08-10 and 10-12 (ends at the limit); 12-14 is left out
    const starts = offer.windows.map((w) => Date.parse(w.startUtc));
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    const limit = failure + MOCK_R503.depotKeepingHours * 3_600_000;
    for (const w of offer.windows) expect(Date.parse(w.endUtc)).toBeLessThanOrEqual(limit);
  });

  it("the offer closes 24 h after the latest failure, and with it when no window fits", () => {
    const first = at("2026-11-04T08:00:00Z");
    const last = at("2026-11-04T20:00:00Z");
    expect(computeSlotOffer([first, last], at("2026-11-05T10:00:00Z"))!.answerByUtc).toBe(
      "2026-11-05T20:00:00.000Z",
    );
    expect(computeSlotOffer([first, last], at("2026-11-05T20:00:00Z"))).toBeNull();
    expect(computeSlotOffer([], at("2026-11-05T10:00:00Z"))).toBeNull();
    // Depot limit (first + 48 h = 6 Nov 08:00Z) is before any window left: null.
    expect(computeSlotOffer([first, last], at("2026-11-06T07:30:00Z"))).toBeNull();
  });
});
