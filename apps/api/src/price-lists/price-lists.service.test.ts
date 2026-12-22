import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import {
  PriceListsService,
  refusalsOf,
  type PriceListCreateIn,
  type PriceListsPort,
} from "./price-lists.service.ts";

const actor: Actor = { accountId: "a", userId: "a", role: "operations" };
const ZONE = "0b0c0d0e-1111-4222-8333-444455556666";
const line = (over: Partial<PriceListCreateIn["prices"][number]> = {}) => ({
  service: "standard" as const,
  zone_id: null,
  base_millimes: 10000,
  packaging_millimes: null,
  ...over,
});
const body = (prices = [line()]): PriceListCreateIn => ({ effective_on: "2026-12-30", prices });

describe("ADM2 (GES-01): the 400s of a new price grid", () => {
  it("DR15: accepts one line per service and zone", () => {
    expect(
      refusalsOf(body([line(), line({ zone_id: ZONE }), line({ service: "express" })])),
    ).toEqual([]);
  });

  it("DR15: names the second line of the same service and zone, the case of the id apart", () => {
    expect(
      refusalsOf(body([line({ zone_id: ZONE }), line({ zone_id: ZONE.toUpperCase() })])),
    ).toEqual([{ name: "prices.1", reason: "duplicate" }]);
  });

  it("refuses an amount JavaScript cannot hold exactly", () => {
    const found = refusalsOf({
      ...body([line({ base_millimes: 2 ** 53, packaging_millimes: 2 ** 60 })]),
      fees: {
        distance_millimes: 2 ** 53,
        weight_included_g: null,
        weight_per_kg_millimes: 0,
        fragile_millimes: null,
      },
    });
    expect(found.map((f) => f.name)).toEqual([
      "prices.0.base_millimes",
      "prices.0.packaging_millimes",
      "fees.distance_millimes",
    ]);
  });

  it("writes nothing on a 400, and dates a good grid by the app clock", async () => {
    const calls: Date[] = [];
    const port = {
      create: async (_a: Actor, at: Date) => {
        calls.push(at);
        return {} as never;
      },
    } as unknown as PriceListsPort;
    const at = new Date("2026-12-22T10:00:00Z");
    const service = new PriceListsService({ port, now: () => at });
    await expect(service.create(actor, body([line(), line()]))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(calls).toEqual([]);
    await service.create(actor, body());
    expect(calls).toEqual([at]);
  });

  it("RV-22: a day before today in Tunis is refused before the database, by the app clock", async () => {
    let writes = 0;
    const port = {
      create: async () => {
        writes += 1;
        return {} as never;
      },
    } as unknown as PriceListsPort;
    // 23:30 UTC on the 22nd is already the 23rd in Tunis.
    const service = new PriceListsService({ port, now: () => new Date("2026-12-22T23:30:00Z") });
    for (const effective_on of ["0000-01-01", "2026-12-22"])
      await expect(service.create(actor, { ...body(), effective_on })).rejects.toMatchObject({
        code: "RULE_REFUSED",
        fields: [{ name: "effective_on", reason: "pastDate" }],
      });
    expect(writes).toBe(0);
    await service.create(actor, { ...body(), effective_on: "2026-12-23" });
    expect(writes).toBe(1);
  });
});
