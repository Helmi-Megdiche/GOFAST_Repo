import { describe, expect, it } from "vitest";
import { UNAVAILABLE_REFUSALS, endsAttempt } from "./unavailable";

describe("R202: which refusals end an attempt, so that the next send takes a new Idempotency-Key", () => {
  it("an answer that says nothing about an earlier send keeps the key", () => {
    expect([...UNAVAILABLE_REFUSALS, "busy", "forbidden"].filter(endsAttempt)).toEqual([]);
  });

  it("a refusal of the content or of the state ends it", () => {
    const decided = ["exceedsDue", "stale", "keyReused", "infected", "invalid"];
    expect(decided.filter(endsAttempt)).toEqual(decided);
  });
});
