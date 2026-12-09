import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CANCEL_OPTIONS, PROOF_LEVELS } from "@fastgo/domain";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

// GH-120a (supervisor S2): the contract copies two enums of the domain. The domain is the source; a value added on one side only fails here.
// RV-12: the comparison itself is tested on a broken copy (an extra and a missing value), so a test that can never fail cannot pass.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(
  readFileSync(
    createRequire(import.meta.url).resolve("@fastgo/contract/openapi.bundled.yaml"),
    "utf8",
  ),
) as Json;
const schemas = spec.components.schemas as Json;
/** A schema, with its `$ref` followed (the bundler keeps references to the shared schemas). */
const resolve = (node: Json): Json =>
  node.$ref ? resolve(schemas[String(node.$ref).split("/").pop()!]) : node;

/** What differs between the contract's list and the domain's: values only one side has. */
export const differences = (contract: readonly string[], domain: readonly string[]) => ({
  extra: contract.filter((v) => !domain.includes(v)).sort(),
  missing: domain.filter((v) => !contract.includes(v)).sort(),
});

describe("the contract copies the domain's enums", () => {
  it("Order.cancel_option.option is the domain's CancelOption, value for value", () => {
    const values = resolve(
      resolve(resolve(schemas.OrderFields).properties.cancel_option).properties.option,
    ).enum as string[];
    expect(values, "the contract enum").toBeDefined();
    expect(differences(values, CANCEL_OPTIONS)).toEqual({ extra: [], missing: [] });
  });
  it("OrderParcel.proof_level is the domain's ProofLevel, value for value", () => {
    const values = resolve(resolve(schemas.OrderParcel).properties.proof_level).enum as string[];
    expect(values, "the contract enum").toBeDefined();
    expect(differences(values, PROOF_LEVELS)).toEqual({ extra: [], missing: [] });
  });

  it("TWIN: the comparison reports an extra value and a missing one", () => {
    expect(differences([...CANCEL_OPTIONS, "invented"], CANCEL_OPTIONS)).toEqual({
      extra: ["invented"],
      missing: [],
    });
    expect(differences(CANCEL_OPTIONS.slice(1), CANCEL_OPTIONS)).toEqual({
      extra: [],
      missing: [CANCEL_OPTIONS[0]],
    });
  });
});
