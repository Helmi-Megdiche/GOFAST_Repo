import { readFileSync } from "node:fs";
import { CLAIM_CATEGORIES, CLAIM_MESSAGE_MAX_CHARS } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bundledSpecPath, loadOperations } from "../http/spec.ts";

// GH-24: packages/contract does not depend on packages/domain, so the two values the contract repeats are compared here (one rule, S1).
// The database CHECK (0031, 2 000) is compared in claims-db.int.test.ts.
describe("GH-24: the contract repeats the domain's cap and categories", () => {
  // Both read outside the tests: on a loaded runner the whole contract can take more than the 5 s of a test.
  const ops = loadOperations();
  const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as {
    components: {
      schemas: Record<string, { properties: Record<string, { description: string }> }>;
    };
  };

  it("both message inputs take CLAIM_MESSAGE_MAX_CHARS code points and refuse one more (the guard's own validator)", () => {
    const at = (id: string, n: number, extra: Record<string, string> = {}) =>
      ops.get(id)!.body!({ message: "😀".repeat(n), ...extra });
    const order = { order_code: "FG-AAAA-BBBB", category: "damage" };
    expect([
      at("createTicket", CLAIM_MESSAGE_MAX_CHARS, order),
      at("createTicket", CLAIM_MESSAGE_MAX_CHARS + 1, order),
    ]).toEqual([true, false]);
    expect([
      at("createTicketMessage", CLAIM_MESSAGE_MAX_CHARS),
      at("createTicketMessage", CLAIM_MESSAGE_MAX_CHARS + 1),
    ]).toEqual([true, false]);
  });

  it("the category description lists exactly the domain's categories, and any non-empty string passes the guard", () => {
    const description = spec.components.schemas.TicketInput!.properties.category!.description;
    const listed = [...description.matchAll(/`([a-z]+)`/g)].map((m) => m[1]);
    expect(listed.filter((c) => c !== "categoryInvalid")).toEqual([...CLAIM_CATEGORIES]);
    expect(
      ops.get("createTicket")!.body!({
        order_code: "FG-AAAA-BBBB",
        category: "refund",
        message: "x",
      }),
    ).toBe(true);
  });
});
