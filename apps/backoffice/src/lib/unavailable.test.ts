import { describe, expect, it } from "vitest";
import { UNAVAILABLE_REFUSALS, endsAttempt } from "./unavailable";

describe("R202: which refusals end an attempt, so that the next send takes a new Idempotency-Key", () => {
  it("a service that did not answer says nothing about an earlier send: the key stays", () => {
    expect([...UNAVAILABLE_REFUSALS, "busy"].filter(endsAttempt)).toEqual([]);
  });

  it("a refusal of the content or of the state ends it", () => {
    const decided = ["exceedsDue", "stale", "keyReused", "forbidden", "infected", "invalid"];
    expect(decided.filter(endsAttempt)).toEqual(decided);
  });
});
