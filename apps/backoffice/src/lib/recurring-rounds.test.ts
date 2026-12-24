import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MERCHANTS_MAX,
  addedStops,
  daysText,
  dueAction,
  dueCards,
  isRecurringView,
  mapRecurringWrite,
  merchantOptions,
  preparedDraft,
  recurringBody,
  recurringMissing,
  type DueRecurringRound,
} from "./recurring-rounds";
import { STOPS_MAX, type EditorStop, type RoundStop } from "./rounds";

const stop = (n: number, over: Partial<RoundStop> = {}): RoundStop => ({
  order_id: `o${n}`,
  leg: "pickup",
  tracking_number: `FG-AAAA-22${n}`,
  state: "waiting",
  place: { zone_id: "z", zone_name: "Lac", point: null, precision: "pin" },
  contact_name: `Client ${n}`,
  window: null,
  parcel_count: 1,
  ended_at: null,
  ...over,
});
const due = (over: Partial<DueRecurringRound> = {}): DueRecurringRound => ({
  recurring_round_id: "r1",
  name: "Boutique Yasmine",
  start_at: "2026-12-24T09:30:00Z",
  weekdays: [1, 3],
  average_parcels: 12,
  round_id: null,
  waiting_count: 2,
  stops: [stop(1), stop(2)],
  ...over,
});
const words = { every: "Tous les jours", day: (n: number) => `j${n}`, separator: ", " };

describe("GES-09 the days of a recurring round", () => {
  it("says every day for seven, else the days in order", () => {
    expect(daysText([1, 2, 3, 4, 5, 6, 7], words)).toBe("Tous les jours");
    expect(daysText([5, 1], words)).toBe("j1, j5");
  });
});

describe("GES-09 the due cards", () => {
  it("shows a day with no round, or a round with orders still waiting", () => {
    const made = due({ recurring_round_id: "r2", round_id: "x", waiting_count: 0 });
    const late = due({ recurring_round_id: "r3", round_id: "x", waiting_count: 1 });
    const empty = due({ recurring_round_id: "r4", waiting_count: 0, stops: [] });
    expect(dueCards([due(), made, late, empty]).map((d) => d.recurring_round_id)).toEqual([
      "r1",
      "r3",
      "r4",
    ]);
  });
  it("offers to prepare, to add, or nothing", () => {
    expect(dueAction(due())).toBe("prepare");
    expect(dueAction(due({ round_id: "x" }))).toBe("add");
    expect(dueAction(due({ waiting_count: 0, stops: [] }))).toBeNull();
  });
  it("prefills the round of the day, Tunis time, and counts what does not fit", () => {
    const made = preparedDraft(due({ waiting_count: 53 }));
    expect(made).toMatchObject({
      name: "Boutique Yasmine",
      date: "2026-12-24",
      time: "10:30",
      left: 51,
    });
    expect(made.stops.map((s) => s.order_id)).toEqual(["o1", "o2"]);
  });
  it("adds only what the round has not, up to the room it has", () => {
    const listed = Array.from(
      { length: STOPS_MAX - 1 },
      (_, i) => ({ order_id: i === 0 ? "o1" : `x${i}`, leg: "pickup" }) as EditorStop,
    );
    const more = addedStops(listed, due({ waiting_count: 3, stops: [stop(1), stop(2), stop(3)] }));
    expect(more.stops.map((s) => [s.order_id, s.state])).toEqual([["o2", "new"]]);
    expect(more.left).toBe(1);
  });
});

describe("GES-09 the recurring round form", () => {
  const form = { name: "  Lac ", weekdays: [3, 1], time: "09:00", company_ids: ["c1"] };
  it("sends a trimmed name and the days in order", () => {
    expect(recurringBody(form)).toEqual({
      name: "Lac",
      weekdays: [1, 3],
      start_time: "09:00",
      company_ids: ["c1"],
    });
  });
  it("says what is missing", () => {
    expect(recurringMissing({ name: " ", weekdays: [], time: "", company_ids: [] })).toEqual({
      name: true,
      weekdays: true,
      time: true,
      merchants: true,
    });
  });
  it("keeps the merchants of the round that the list leaves out, by name", () => {
    expect(
      merchantOptions(
        [{ company_id: "b", name: "Bey" }],
        [
          { company_id: "z", name: "Zina" },
          { company_id: "b", name: "Bey" },
          { company_id: "a", name: "Amal" },
        ],
      ).map((m) => m.company_id),
    ).toEqual(["a", "b", "z"]);
  });
  it("reads the refusals, with the merchant named", () => {
    const body = (name: string, reason: string) => ({ error: { fields: [{ name, reason }] } });
    expect(mapRecurringWrite(422, body("company_ids.1", "notAMerchant"))).toEqual({
      status: "refused",
      refusal: "notAMerchant",
      merchant: 1,
    });
    expect(mapRecurringWrite(409, body("recurring_round", "recurringRoundChanged"))).toEqual({
      status: "refused",
      refusal: "recurringRoundChanged",
      merchant: null,
    });
    expect(mapRecurringWrite(204, undefined)).toEqual({ status: "ok" });
    expect(mapRecurringWrite(401, undefined)).toEqual({ status: "unauthorized" });
  });
  it("keeps the limit of the contract", () => {
    const yaml = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../packages/contract/schemas/recurring-round.yaml",
      ),
      "utf8",
    );
    expect(yaml).toContain(`maxItems: ${MERCHANTS_MAX}\n`);
  });
  it("has its own address", () => {
    expect(isRecurringView(new URLSearchParams("vue=recurrentes"))).toBe(true);
    expect(isRecurringView(new URLSearchParams("vue=autre"))).toBe(false);
  });
});
