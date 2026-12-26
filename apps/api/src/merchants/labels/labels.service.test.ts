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
  parcels: [
    {
      id: `${id.slice(0, 8)}-0000-4000-8000-0000000000ff`,
      barcode: `FG-${id.slice(0, 4)}-1`,
      status,
    },
  ],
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

  it("PRO-06: format gives the page size, A6 by default", async () => {
    const s = service([order(A)]);
    const size = async (format?: "a6" | "thermal") =>
      /\/MediaBox \[0 0 ([^\]]+)\]/.exec(
        (await s.labels.labels(actor, [A], "fr", format ? { format } : {})).toString("latin1"),
      )![1];
    expect(await size()).toBe("297.64 419.53");
    expect(await size("a6")).toBe("297.64 419.53");
    expect(await size("thermal")).toBe("283.46 425.2");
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

  it.each(["operations", "agent", "logistics", "admin"] as const)(
    "PRO-06 DR10: the %s reads any order and prints a parcel already at the depot",
    async (role) => {
      const s = service([order(A, "at_depot")]);
      expect(pages(await s.labels.labels({ ...actor, role }, [A], "fr"))).toBe(1);
      expect(s.calls[0]![1]).toBeNull();
    },
  );

  it.each(["merchant", "customer_service", "management", "driver", "individual"] as const)(
    "PRO-06: the %s keeps the company scope and only the parcels to collect (fails closed)",
    async (role) => {
      const s = service([order(A, "at_depot")]);
      await expect(s.labels.labels({ ...actor, role }, [A], "fr")).rejects.toMatchObject({
        code: "STATE_CONFLICT",
      });
      expect(s.calls[0]![1]).toBe("company-1");
    },
  );

  it("PRO-06: parcel_id prints that parcel alone, in any case; one of no order sent is not found", async () => {
    const own = `${A.slice(0, 8)}-0000-4000-8000-0000000000ff`;
    const s = service([order(A), order(B)]);
    expect(pages(await s.labels.labels(actor, [A, B], "fr", { parcelId: own.toUpperCase() }))).toBe(
      1,
    );
    await expect(
      s.labels.labels(actor, [A, B], "fr", { parcelId: "cccccccc-0000-4000-8000-000000000003" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const taken = service([order(A, "taken")]);
    await expect(taken.labels.labels(actor, [A], "fr", { parcelId: own })).rejects.toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "order_id", reason: "noParcelToLabel" }],
    });
  });
});
