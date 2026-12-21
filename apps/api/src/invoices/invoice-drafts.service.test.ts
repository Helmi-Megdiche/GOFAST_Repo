import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { invoiceDraftErrorOf } from "./invoice-drafts.repo.ts";
import { InvoiceDraftsService, type InvoiceDraftsPort } from "./invoice-drafts.service.ts";

// MER2 (FIN-02): what the service and the error table decide without a database.

const actor = { userId: "u", accountId: "u", role: "accountant" } as Actor;
const port = (over: Partial<InvoiceDraftsPort>): InvoiceDraftsPort => over as InvoiceDraftsPort;

describe("MER2 invoice drafts service", () => {
  it("FIN-02 R603: the issue gets the API clock (RV-08)", async () => {
    const seen: Date[] = [];
    const at = new Date("2027-01-05T10:00:00Z");
    const service = new InvoiceDraftsService({
      now: () => at,
      port: port({
        issue: (_a, when) => {
          seen.push(when);
          return Promise.resolve({} as never);
        },
      }),
    });
    await service.issue(actor, "id");
    expect(seen).toEqual([at]);
  });

  it("a bad cursor is VALIDATION_FAILED and an unknown draft NOT_FOUND", async () => {
    const service = new InvoiceDraftsService({
      port: port({
        list: () => Promise.resolve("badCursor" as const),
        get: () => Promise.resolve(null),
      }),
    });
    await expect(service.list(actor, { limit: 20 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(service.get(actor, "id")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("R602: the definer's refusals are 409 STATE_CONFLICT with their reason", () => {
    for (const reason of ["alreadyIssued", "periodOpen", "noContract", "noBuyer"])
      expect(invoiceDraftErrorOf({ cause: { code: "55000", hint: reason } })).toMatchObject({
        code: "STATE_CONFLICT",
        fields: [{ name: "status", reason }],
      });
    expect(invoiceDraftErrorOf({ code: "P0002" })).toMatchObject({ code: "NOT_FOUND" });
    expect(invoiceDraftErrorOf({ code: "42501" })).toMatchObject({ code: "ACCESS_DENIED" });
    expect(invoiceDraftErrorOf(new Error("other"))).toBeUndefined();
  });
});
