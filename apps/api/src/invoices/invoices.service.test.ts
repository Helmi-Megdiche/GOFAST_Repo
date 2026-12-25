import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import {
  InvoicesService,
  type InvoiceListOut,
  type InvoicesPort,
  type InvoiceTotalsFigures,
} from "./invoices.service.ts";

// INV1: the service's own decisions. The scope and the amounts are the database's (invoices-db.int.test.ts, invoices.int.test.ts).
const actor = (role: Actor["role"]): Actor => ({ accountId: "a", userId: "u", role });
const empty: InvoiceListOut = { items: [], next_cursor: null };
const figures: InvoiceTotalsFigures = {
  invoiced: { total_millimes: 1, invoices: 1 },
  receivables: { due_millimes: 1, invoices: 1 },
  overdue: { due_millimes: 0, invoices: 0 },
  el_fatoora: { queued: 1, rejected: 0 },
};
// 23:30 UTC on 31 Dec is already January in Tunis.
const NOW = new Date("2026-12-31T23:30:00.000Z");
const make = (port: Partial<InvoicesPort> = {}) => {
  const list = vi.fn(async () => empty as InvoiceListOut | "badCursor");
  const get = vi.fn(async () => null);
  const totals = vi.fn(async () => figures);
  const service = new InvoicesService({
    port: { list, get, totals, ...port },
    money: { isMoneyAdmin: async () => true },
    now: () => NOW,
  });
  return { list, get, totals, service };
};

describe("INV1: the invoice service", () => {
  it("DR25 EX09: customer_id is refused to a customer (individual or merchant) with staffOnly, even their own id, and the port is not called", async () => {
    for (const role of ["individual", "merchant"] as const) {
      const { service, list } = make();
      await expect(service.list(actor(role), { customerId: "x", limit: 20 })).rejects.toMatchObject(
        {
          code: "VALIDATION_FAILED",
          fields: [{ name: "customer_id", reason: "staffOnly" }],
        },
      );
      expect(list).not.toHaveBeenCalled();
    }
  });

  it("DR25: every staff role of the route may filter by customer_id", async () => {
    for (const role of [
      "management",
      "operations",
      "customer_service",
      "accountant",
      "admin",
    ] as const) {
      const { service, list } = make();
      await service.list(actor(role), { customerId: "x", limit: 20 });
      expect(list).toHaveBeenCalledOnce();
    }
  });

  it("a date the database cannot read is a 400 naming the field, not a 500", async () => {
    const { service } = make();
    await expect(
      service.list(actor("accountant"), { from: "0000-01-01", to: "2026-01-01", limit: 20 }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "from", reason: "invalid" }],
    });
  });

  it("a cursor the port refuses is a 400 naming the cursor", async () => {
    const { service } = make({ list: async () => "badCursor" });
    await expect(service.list(actor("admin"), { cursor: "zz", limit: 20 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "cursor", reason: "invalid" }],
    });
  });

  it("EX09: an invoice the port does not return is 404", async () => {
    const { service } = make();
    await expect(service.get(actor("individual"), "id")).rejects.toBeInstanceOf(ApiError);
    await expect(service.get(actor("individual"), "id")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("DR25 FIN-07 RA17: the list and the detail are read at the API clock's instant", async () => {
    const { service, list, get } = make();
    await service.list(actor("accountant"), { overdue: true, limit: 20 });
    expect(list).toHaveBeenCalledWith(
      actor("accountant"),
      { overdue: true, limit: 20 },
      NOW.toISOString(),
    );
    await expect(service.get(actor("accountant"), "id")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(get).toHaveBeenCalledWith(actor("accountant"), "id", NOW.toISOString());
  });

  it("DR02 FIN-02 RA17: the totals are of the current month in Tunis, at one instant", async () => {
    const { service, totals } = make();
    await expect(service.totals(actor("accountant"))).resolves.toEqual({
      generated_at: NOW.toISOString(),
      month: "2027-01",
      ...figures,
    });
    expect(totals).toHaveBeenCalledWith(actor("accountant"), {
      month: "2027-01-01",
      at: NOW.toISOString(),
    });
  });

  it("DR02 RA17: neither a customer nor customer service gets the totals, and the port is not called", async () => {
    for (const role of ["individual", "merchant", "customer_service"] as const) {
      const { service, totals } = make();
      await expect(service.totals(actor(role))).rejects.toMatchObject({ code: "ACCESS_DENIED" });
      expect(totals).not.toHaveBeenCalled();
    }
  });
});
