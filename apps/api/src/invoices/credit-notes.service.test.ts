import { describe, expect, it } from "vitest";
import type { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { CreditNotesService, type CreditNotesPort } from "./credit-notes.service.ts";

// INV2 RV-22: what the input alone decides is answered by the service, before the port (the database) is called.

const actor: Actor = { userId: "u1", accountId: "u1", role: "customer_service" };

function setup() {
  const calls: unknown[][] = [];
  const port = {
    async propose(...args: unknown[]) {
      calls.push(args);
      return { id: "c1" };
    },
  } as unknown as CreditNotesPort;
  return {
    svc: new CreditNotesService({ port, now: () => new Date("2026-12-01T10:00:00Z") }),
    calls,
  };
}
const refused = async (f: () => unknown) => {
  try {
    await f();
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("not refused");
};

describe("CreditNotesService.propose (RV-22)", () => {
  it("R603 RV-22: a reason blank after trimming is 422 reasonRequired and the port is not called", async () => {
    for (const reason of ["", "   ", " \t\n "]) {
      const { svc, calls } = setup();
      const e = await refused(() =>
        svc.propose(actor, { invoice_id: "i1", total_millimes: 100, reason }),
      );
      expect(e.code).toBe("RULE_REFUSED");
      expect(e.fields).toEqual([{ name: "reason", reason: "reasonRequired" }]);
      expect(calls).toHaveLength(0);
    }
  });

  it("RV-22: a NUL character or a bad amount is 400 and the port is not called; a good input reaches the port trimmed", async () => {
    const { svc, calls } = setup();
    for (const body of [
      { invoice_id: "i1", total_millimes: 100, reason: "a\u0000b" },
      { invoice_id: "i1", total_millimes: 0, reason: "x" },
      { invoice_id: "i1", total_millimes: 2 ** 53, reason: "x" },
    ])
      expect((await refused(() => svc.propose(actor, body))).code).toBe("VALIDATION_FAILED");
    expect(calls).toHaveLength(0);
    await svc.propose(actor, { invoice_id: "i1", total_millimes: 100, reason: "  ok  " });
    expect(calls[0]?.[4]).toBe("ok");
  });
});
