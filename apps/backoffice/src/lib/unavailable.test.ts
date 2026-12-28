import { describe, expect, it } from "vitest";
import { UNAVAILABLE_REFUSALS, endsAttempt, unsureAfter } from "./unavailable";

describe("R202: which refusals end an attempt, so that the next send takes a new Idempotency-Key", () => {
  it("an answer that says nothing about an earlier send keeps the key", () => {
    expect([...UNAVAILABLE_REFUSALS, "busy", "forbidden"].filter(endsAttempt)).toEqual([]);
  });

  it("a refusal of the content or of the state ends it", () => {
    const decided = ["exceedsDue", "stale", "keyReused", "infected", "invalid"];
    expect(decided.filter(endsAttempt)).toEqual(decided);
  });
});

describe("R202: may an earlier send have written, after this answer?", () => {
  it("a cut or a 503 leaves it in doubt", () => {
    for (const said of ["unavailable", ...UNAVAILABLE_REFUSALS])
      expect([unsureAfter(false, said), unsureAfter(true, said)]).toEqual([true, true]);
  });

  it("a busy key or a 403 changes nothing", () => {
    for (const said of ["busy", "forbidden"])
      expect([unsureAfter(false, said), unsureAfter(true, said)]).toEqual([false, true]);
  });

  it("a refusal of the content or of the state settles it", () => {
    for (const said of ["exceedsDue", "stale", "invalid"])
      expect(unsureAfter(true, said)).toBe(false);
  });
});
