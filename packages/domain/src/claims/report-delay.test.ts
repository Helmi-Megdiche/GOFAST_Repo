import { describe, expect, it } from "vitest";
import {
  claimReportDeadlineMs,
  findingProblem,
  hasReportDelay,
  type ReportFacts,
} from "./report-delay";
import { CLAIM_CATEGORIES } from "./state";

// The clock is an argument (RV-08). Tunis is UTC+1: 10:30 there is 09:30 UTC.
const HOUR = 3_600_000;
const FOUND = { foundOn: "2026-11-10", foundTime: "10:30" };
const FOUND_MS = Date.UTC(2026, 10, 10, 9, 30);
const DAY_ONLY = { foundOn: "2026-11-10", foundTime: null };
const DAY_END = Date.UTC(2026, 10, 10, 23, 0);
const facts = {
  category: "loss",
  finding: null,
  deliveredAtMs: null,
  lossValidatedAtMs: null,
};

const due = (from: ReportFacts) => claimReportDeadlineMs(from, 48);

describe("T48 R801: until when a loss or a damage can be reported", () => {
  it("only a damage and a loss have the delay", () => {
    expect(CLAIM_CATEGORIES.filter(hasReportDelay)).toEqual(["damage", "loss"]);
    for (const category of ["delay", "billing", "other", "contact"]) {
      expect(due({ ...facts, category, deliveredAtMs: 0 })).toBeNull();
    }
  });

  it.each(["damage", "loss"])("%s: 48 h after the finding, or after the delivery", (category) => {
    expect(due({ ...facts, category, finding: FOUND })).toBe(FOUND_MS + 48 * HOUR);
    expect(due({ ...facts, category, deliveredAtMs: FOUND_MS })).toBe(FOUND_MS + 48 * HOUR);
  });

  it("the later date counts, whichever it is", () => {
    for (const shift of [-5 * HOUR, 5 * HOUR]) {
      const deliveredAtMs = FOUND_MS + shift;
      expect(due({ ...facts, finding: FOUND, deliveredAtMs })).toBe(
        Math.max(FOUND_MS, deliveredAtMs) + 48 * HOUR,
      );
    }
  });

  it("a loss GOFAST validated later counts for a loss, not for a damage", () => {
    const later = { ...facts, finding: FOUND, lossValidatedAtMs: FOUND_MS + HOUR };
    expect(due(later)).toBe(FOUND_MS + 49 * HOUR);
    expect(due({ ...later, category: "damage" })).toBe(FOUND_MS + 48 * HOUR);
  });

  it("a day with no hour counts to its end in Tunis", () => {
    expect(due({ ...facts, finding: DAY_ONLY })).toBe(DAY_END + 48 * HOUR);
  });

  it("R801: the order's own delay (72 h) counts", () => {
    expect(claimReportDeadlineMs({ ...facts, deliveredAtMs: FOUND_MS }, 72)).toBe(
      FOUND_MS + 72 * HOUR,
    );
  });

  it("nothing to count from: no deadline", () => {
    expect(due(facts)).toBeNull();
  });
});

describe("T48 R801: a stated finding must be possible", () => {
  const range = { atMs: FOUND_MS + HOUR, earliestMs: FOUND_MS - HOUR };

  it("refuses what is not a date or a time", () => {
    for (const foundOn of ["2026-02-30", "2026-13-01", "10/11/2026", ""]) {
      expect(findingProblem({ foundOn, foundTime: null }, range)).toBe("invalid");
    }
    for (const foundTime of ["24:00", "9:30", "10:60", ""]) {
      expect(findingProblem({ ...FOUND, foundTime }, range)).toBe("invalid");
    }
  });

  it("refuses the future: the next minute, the next day", () => {
    expect(findingProblem(FOUND, { ...range, atMs: FOUND_MS })).toBeNull();
    expect(findingProblem(FOUND, { ...range, atMs: FOUND_MS - 1 })).toBe("inFuture");
    expect(findingProblem(DAY_ONLY, range)).toBeNull();
    expect(findingProblem({ ...DAY_ONLY, foundOn: "2026-11-11" }, range)).toBe("inFuture");
  });

  it("refuses what is before the pickup, and takes the minute and the day of the pickup", () => {
    expect(findingProblem(FOUND, { ...range, earliestMs: FOUND_MS + 59_000 })).toBeNull();
    expect(findingProblem(FOUND, { ...range, earliestMs: FOUND_MS + 60_000 })).toBe("beforePickup");
    expect(findingProblem(DAY_ONLY, { ...range, earliestMs: DAY_END - 1 })).toBeNull();
    expect(findingProblem(DAY_ONLY, { atMs: DAY_END + HOUR, earliestMs: DAY_END })).toBe(
      "beforePickup",
    );
  });
});
