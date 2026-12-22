import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadOperations } from "./spec.ts";

describe("RV-22: the uuid format of the contract", () => {
  const operations = loadOperations();
  const uuid = randomUUID();
  const refused = [`urn:uuid:${uuid}`, "-".repeat(36), uuid.replaceAll("-", "")];

  it("RV-22: a path value is the 8-4-4-4-12 hex form only", () => {
    const id = operations.get("approvePriceList")!.params.find((p) => p.name === "id")!;
    for (const v of [uuid, uuid.toUpperCase()]) expect(id.validate({ v })).toBe(true);
    for (const v of refused) expect(id.validate({ v }), v).toBe(false);
  });

  it("RV-22: the same in a body", () => {
    const body = operations.get("createPriceList")!.body!;
    const sent = (contract_id: string) => ({
      effective_on: "2026-12-30",
      contract_id,
      prices: [{ service: "standard", zone_id: null, base_millimes: 1, packaging_millimes: null }],
    });
    expect(body(sent(uuid)), JSON.stringify(body.errors)).toBe(true);
    for (const v of refused) expect(body(sent(v)), v).toBe(false);
  });
});

describe("loadOperations reads the contract once per process", () => {
  it("gives the same operations on a second call, so an app boot does not compile the contract again", () => {
    expect(loadOperations()).toBe(loadOperations());
  });
});
