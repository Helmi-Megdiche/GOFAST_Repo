import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanPdf } from "../pdf/scan.test-util.ts";
import { startOrderWorld, type OrderWorld, type Who } from "./order-mail-setup.ts";

// CMD-06 (CLX1): GET /v1/orders/{id}/slip over HTTP. What the slip says is in orders/slip.test.ts.
let world: OrderWorld;
let owner: Who;
let order: { id: string; tracking_number: string };

beforeAll(async () => {
  world = await startOrderWorld();
  owner = await world.account("individual");
  order = await world.place(owner);
}, 240_000);
afterAll(async () => world?.stop());

const slip = (who: Who | null, id: string, query = "") =>
  world.app.inject({
    method: "GET",
    url: `/v1/orders/${id}/slip${query}`,
    headers: who ? { cookie: `session=${who.cookie}` } : {},
  });

describe("CMD-06: the order slip", () => {
  it("CMD-06: the owner downloads a PDF named after the tracking number, never cached", async () => {
    for (const query of ["", "?lang=ar", "?lang=en"]) {
      const res = await slip(owner, order.id, query);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.headers["content-disposition"]).toBe(
        `attachment; filename="${order.tracking_number}.pdf"`,
      );
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    }
  });

  it("R202: another customer's order is 404 like an unknown id; no session is 401; a bad lang is 400", async () => {
    const other = await world.account("individual");
    expect((await slip(other, order.id)).statusCode).toBe(404);
    expect((await slip(owner, randomUUID())).statusCode).toBe(404);
    expect((await slip(null, order.id)).statusCode).toBe(401);
    expect((await slip(owner, order.id, "?lang=de")).statusCode).toBe(400);
  });

  it("CMD-06: staff download it; an accountant may not (the driver: rights-matrix)", async () => {
    for (const role of ["agent", "operations", "admin", "logistics", "customer_service"])
      expect((await slip(await world.account(role), order.id)).statusCode, role).toBe(200);
    expect((await slip(await world.account("accountant"), order.id)).statusCode).toBe(403);
  });

  it("LIV-05 BO-08: what is scanned on the slip and on the depot's label finds that one parcel", async () => {
    const staff = await world.account("operations");
    const get = async (who: Who, url: string) => {
      const res = await world.app.inject({
        method: "GET",
        url,
        headers: { cookie: `session=${who.cookie}` },
      });
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      return res;
    };
    const parcels = (await get(owner, `/v1/orders/${order.id}`)).json().parcels as {
      id: string;
      barcode: string;
    }[];
    const printed = (await scanPdf((await slip(owner, order.id)).rawPayload)).flat();
    expect(printed.sort()).toEqual(parcels.map((p) => p.barcode).sort());
    const second = parcels[1]!;
    const label = await get(staff, `/v1/parcel-labels?order_id=${order.id}&parcel_id=${second.id}`);
    const [[read]] = (await scanPdf(label.rawPayload)) as [[string]];
    for (const code of [...printed, read]) {
      const found = (await get(staff, `/v1/parcels?q=${encodeURIComponent(code)}`)).json().items;
      expect(found.map((p: { barcode: string }) => p.barcode)).toEqual([code]);
    }
    expect(read).toBe(second.barcode);
  });
});
