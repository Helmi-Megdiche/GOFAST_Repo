import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compileValidators, loadOperations } from "./spec.ts";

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

describe("the validators are compiled when first used, or all at once by the api process", () => {
  const dir = mkdtempSync(join(tmpdir(), "spec-"));
  afterAll(() => rmSync(dir, { recursive: true }));
  // A schema Ajv refuses to compile shows when the compiling happens.
  const file = join(dir, "broken.yaml");
  writeFileSync(
    file,
    `components: {}
paths:
  /v1/x:
    post:
      operationId: broken
      x-roles: [public]
      parameters: [{ name: q, in: query, schema: { type: string } }]
      requestBody: { content: { application/json: { schema: { type: nonsense } } } }
`,
  );

  it("reading the contract compiles nothing: an app start in the tests stays short on a busy machine", () => {
    const op = loadOperations(file).get("broken")!;
    expect(op.params[0]!.validate({ v: "a" })).toBe(true);
    expect(() => op.body).toThrow(/type must be/);
  });

  it("compileValidators stops a start whose contract holds a schema that cannot be compiled", () => {
    expect(() => compileValidators(loadOperations(file))).toThrow(/type must be/);
  });

  // Grows with every route. 23 Dec 2026: 1.3 s on a dev machine, 5.2 s on a slow CI runner (over the default limit of 5 s).
  it("every schema of the real contract compiles, once", () => {
    const operations = loadOperations();
    compileValidators(operations);
    const op = operations.get("createPriceList")!;
    expect(op.body).toBe(op.body);
  }, 30_000);
});
