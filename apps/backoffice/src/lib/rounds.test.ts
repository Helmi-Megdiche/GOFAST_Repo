import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NAME_MAX,
  STOPS_MAX,
  currentStop,
  dropsKey,
  mapWrite,
  parseRoundsView,
  positionOf,
  roundsSearch,
  shiftDay,
  startInstant,
  tunisClock,
  tunisDay,
} from "./rounds";

const error = (name: string, reason: string, code = "STATE_CONFLICT") => ({
  error: { code, fields: [{ name, reason }] },
});

describe("BO-15 A07 rounds", () => {
  it("keeps the limits of the contract", () => {
    const schema = readFileSync(
      fileURLToPath(
        new URL("../../../../packages/contract/schemas/round.yaml", import.meta.url),
      ),
      "utf8",
    );
    expect(schema).toContain(`maxLength: ${NAME_MAX}`);
    expect(schema).toContain(`maxItems: ${STOPS_MAX}`);
  });

  it("reads and writes the day and the round of the address", () => {
    const view = parseRoundsView(new URLSearchParams("jour=2026-12-30&tournee=abc"), "2026-12-24");
    expect(view).toEqual({ day: "2026-12-30", round: "abc" });
    expect(roundsSearch(view, "2026-12-24")).toBe("jour=2026-12-30&tournee=abc");
    expect(parseRoundsView(new URLSearchParams("jour=nope"), "2026-12-24").day).toBe("2026-12-24");
    expect(roundsSearch({ day: "2026-12-24", round: null }, "2026-12-24")).toBe("");
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("works in Tunis time", () => {
    expect(startInstant("2026-12-24", "14:00")).toBe("2026-12-24T13:00:00.000Z");
    expect(tunisDay("2026-12-24T23:30:00Z")).toBe("2026-12-25");
    expect(tunisClock("2026-12-24T13:00:00Z")).toBe("14:00");
  });

  it("finds the current stop and counts places without the gone ones", () => {
    const stops = [{ state: "done" }, { state: "gone" }, { state: "waiting" }] as const;
    expect(currentStop(stops)).toBe(2);
    expect(positionOf(stops, 2)).toBe(2);
    expect(currentStop([{ state: "done" }])).toBe(-1);
  });

  it("names the refusal and the stop, and keeps the key unless the server answered for good", () => {
    const refused = mapWrite(422, error("stops.2", "cashCeiling", "RULE_REFUSED"));
    expect(refused).toEqual({ status: "refused", refusal: "cashCeiling", stop: 2 });
    expect(dropsKey(refused)).toBe(true);
    expect(mapWrite(409, error("round", "roundChanged"))).toMatchObject({
      refusal: "roundChanged",
      stop: null,
    });
    for (const [status, body] of [
      [409, error("request", "busy")],
      [409, { error: { code: "KEY_REUSED", fields: [] } }],
      [500, {}],
      [403, {}],
    ] as const)
      expect(dropsKey(mapWrite(status, body))).toBe(false);
    expect(dropsKey(mapWrite(201, {}))).toBe(true);
  });
});
