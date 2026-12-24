import { describe, expect, it } from "vitest";
import { MISSION_NEXT, type MissionStatus } from "@fastgo/domain";
import { FIXTURE_MISSIONS } from "./data/fixtures/missions";
import type { Mission } from "./data";
import { MISSION_PLACE, groupMissions, stepStop } from "./missions";

const ALL = Object.keys(MISSION_NEXT) as MissionStatus[];
const base = FIXTURE_MISSIONS[0] as Mission;
const make = (id: string, status: MissionStatus, offeredAt: string): Mission => ({
  ...base,
  id,
  status,
  offeredAt,
});

describe("AL04 groups (RV-14)", () => {
  it("every mission state has a place, and the table lists exactly the domain states", () => {
    expect(Object.keys(MISSION_PLACE).sort()).toEqual([...ALL].sort());
  });

  it.each(ALL)("a lone %s mission lands where the table says", (status) => {
    const { current, next } = groupMissions([make("m", status, "2026-12-09T08:00:00Z")]);
    const shown = current !== null || next.length > 0;
    expect(shown).toBe(MISSION_PLACE[status] === "list");
  });

  it("the three missions of Sami: the first offered is En cours, the two others follow in order", () => {
    const { current, next } = groupMissions(
      FIXTURE_MISSIONS.filter((m) => m.driverId === "drv-sami"),
    );
    expect(current?.id).toBe("mis-1");
    expect(next.map((m) => m.id)).toEqual(["mis-2", "mis-3"]);
  });

  it("a mission where the driver already arrived goes first, whatever its offer time", () => {
    const { current, next } = groupMissions([
      make("early", "accepted", "2026-12-09T08:00:00Z"),
      make("there", "arrived", "2026-12-09T09:00:00Z"),
    ]);
    expect(current?.id).toBe("there");
    expect(next.map((m) => m.id)).toEqual(["early"]);
  });

  it("proposed, refused, expired and finished missions never reach the list", () => {
    const { current, next } = groupMissions(
      (["proposed", "refused", "expired", "finished"] as const).map((s) =>
        make(s, s, "2026-12-09T08:00:00Z"),
      ),
    );
    expect(current).toBeNull();
    expect(next).toEqual([]);
  });

  it("BO-15 A07: the missions of a round follow the round, after an arrived one and before the others", () => {
    const inRound = (id: string, position: number, status: MissionStatus = "accepted") => ({
      ...make(id, status, "2026-12-09T09:00:00Z"),
      round: { roundId: "r1", name: "Lac", position, stopCount: 8 },
    });
    const alone = make("alone", "accepted", "2026-12-09T07:00:00Z");
    const ids = (list: Mission[]) => {
      const { current, next } = groupMissions(list);
      return [current!, ...next].map((m) => m.id);
    };
    expect(ids([alone, inRound("third", 3), inRound("first", 1)])).toEqual([
      "first",
      "third",
      "alone",
    ]);
    expect(ids([inRound("first", 1), inRound("there", 5, "arrived")])).toEqual(["there", "first"]);
  });

  it("BO-15 A07: rounds by planned start, today's before the single missions and a later day's after them", () => {
    const at = new Date("2026-12-09T08:00:00Z");
    const stop = (roundId: string, position: number, startAt?: string): Mission => ({
      ...make(`${roundId}-${position}`, "accepted", "2026-12-09T07:00:00Z"),
      round: { roundId, name: roundId, position, stopCount: 2, ...(startAt && { startAt }) },
    });
    const single = make("alone", "accepted", "2026-12-09T06:00:00Z");
    const ids = (list: Mission[]) => {
      const { current, next } = groupMissions(list, at);
      return [current!, ...next].map((m) => m.id);
    };
    // 23:30 UTC on the 9th is already the 10th in Tunis
    const later = "2026-12-09T23:30:00Z";
    const today = "2026-12-09T13:00:00Z";
    const yesterday = "2026-12-08T13:00:00Z";
    expect(
      ids([
        stop("a", 2, later),
        single,
        stop("b", 2, today),
        stop("a", 1, later),
        stop("c", 1, yesterday),
        stop("b", 1, today),
      ]),
    ).toEqual(["c-1", "b-1", "b-2", "alone", "a-1", "a-2"]);
    // a row saved before the start was sent counts as due, by its offer
    expect(ids([single, stop("old", 1), stop("b", 1, today)])).toEqual(["old-1", "b-1", "alone"]);
  });

  it("does not change its input", () => {
    const input = [
      make("b", "accepted", "2026-12-09T09:00:00Z"),
      make("a", "accepted", "2026-12-09T08:00:00Z"),
    ];
    groupMissions(input);
    expect(input.map((m) => m.id)).toEqual(["b", "a"]);
  });
});

describe("stepStop", () => {
  it("a pickup mission is about its pickup stop and a delivery mission about its delivery stop", () => {
    expect(stepStop({ ...base, kind: "pickup" })).toBe(base.pickup);
    expect(stepStop({ ...base, kind: "delivery" })).toBe(base.delivery);
  });
});
