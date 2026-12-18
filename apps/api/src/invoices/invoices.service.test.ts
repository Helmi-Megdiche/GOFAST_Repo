import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { InvoicesService, type InvoiceListOut, type InvoicesPort } from "./invoices.service.ts";

// INV1: the service's own decisions. The scope and the amounts are the database's (invoices-db.int.test.ts, invoices.int.test.ts).
const actor = (role: Actor["role"]): Actor => ({ accountId: "a", userId: "u", role });
const empty: InvoiceListOut = { items: [], next_cursor: null };
const make = (port: Partial<InvoicesPort> = {}) => {
  const list = vi.fn(async () => empty as InvoiceListOut | "badCursor");
  const get = vi.fn(async () => null);
  return { list, get, service: new InvoicesService({ port: { list, get, ...port } }) };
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
});
