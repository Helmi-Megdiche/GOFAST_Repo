import { describe, expect, it } from "vitest";
import { afterSignOut, type SessionState } from "./session-state";

// GH-25 25b S1: what the browser remembers once DELETE /v1/sessions answered.
const ready: SessionState = {
  phase: "ready",
  me: { account_id: "a", user_id: "u", kind: "staff", role: "agent", name: "N" } as never,
};

describe("afterSignOut", () => {
  it("a sign-out that happened forgets the person and marks the screen as leaving on purpose", () => {
    expect(afterSignOut(ready, true)).toEqual({
      state: { phase: "ready", me: null, leaving: true },
      failed: false,
    });
  });
  it("a sign-out that did not happen KEEPS the person and says the service did not answer", () => {
    expect(afterSignOut(ready, false)).toEqual({ state: ready, failed: true });
  });
});
