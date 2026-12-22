import { describe, expect, it } from "vitest";
import type { Actor } from "../../http/session.ts";
import { LabelsService, type LabelsPort } from "./labels.service.ts";
import type { LabelOrder } from "./model.ts";

// PRO-06: which labels are printed and which calls are refused.
const actor: Actor = { accountId: "company-1", userId: "user-1", role: "merchant" };
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const order = (id: string, status = "to_collect"): LabelOrder => ({
  id,
  createdAt: new Date("2026-11-02T09:00:00Z"),
  recipient: "Amel B.",
  phone: "+21650000000",
  address: "Rue Test",
  landmark: null,
  city: null,
  parcels: [{ barcode: `FG-${id.slice(0, 4)}-1`, status }],
});

function service(stored: LabelOrder[]) {
  const calls: unknown[][] = [];
  const port: LabelsPort = {
    orders: async (...args) => {
      calls.push(args);
      return stored;
    },
  };
  return { calls, labels: new LabelsService({ port }) };
}
const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;

describe("PRO-06: the labels service", () => {
  it("PRO-06: reads with the actor's company, lowercased ids, and prints a PDF", async () => {
    const s = service([order(B), order(A)]);
    const pdf = await s.labels.labels(actor, [A.toUpperCase(), B], "fr");
    expect(pages(pdf)).toBe(2);
    expect(s.calls).toEqual([[actor, "company-1", [A, B]]]);
  });

  it("PRO-06: the same uuid in two cases is a repeat, refused before any read", async () => {
    const s = service([order(A)]);
    await expect(s.labels.labels(actor, [A, A.toUpperCase()], "fr")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "order_id", reason: "invalid" }],
    });
    expect(s.calls).toEqual([]);
  });

  it("PRO-06: one order not returned refuses the whole request", async () => {
    const s = service([order(A)]);
    await expect(s.labels.labels(actor, [A, B], "fr")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("PRO-06: nothing left to print is a conflict", async () => {
    const s = service([order(A, "taken"), order(B, "canceled")]);
    await expect(s.labels.labels(actor, [A, B], "fr")).rejects.toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "order_id", reason: "noParcelToLabel" }],
    });
  });
});
