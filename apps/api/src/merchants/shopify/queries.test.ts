import { readFileSync } from "node:fs";
import { buildSchema, coerceInputValue, isInputType, parse, validate } from "graphql";
import { describe, expect, it } from "vitest";
import { API_VERSION } from "./client.ts";
import * as queries from "./queries.ts";

const sdl = readFileSync(new URL(`./admin-${API_VERSION}.graphql`, import.meta.url), "utf8");
const schema = buildSchema(sdl);

describe("PRO-08 the operations of the Shopify app", () => {
  it.each(Object.entries(queries))("PRO-08 %s is valid against Shopify's schema", (_, query) => {
    expect(validate(schema, parse(query)).map((e) => e.message)).toEqual([]);
    expect(sdl.length).toBeLessThan(60_000);
  });

  it.each([
    [
      "FulfillmentInput",
      {
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: "gid://shopify/FulfillmentOrder/1" }],
        trackingInfo: { company: "x", number: "FG-1", url: "https://example.tn" },
        notifyCustomer: false,
      },
    ],
    [
      "FulfillmentEventInput",
      {
        fulfillmentId: "gid://shopify/Fulfillment/1",
        status: "CARRIER_PICKED_UP",
        happenedAt: "2027-03-03T09:00:00.000Z",
      },
    ],
  ])("PRO-08 the %s we send is one", (name, value) => {
    const type = schema.getType(name)!;
    expect(isInputType(type)).toBe(true);
    expect(() => coerceInputValue(value, type as never)).not.toThrow();
    expect(coerceInputValue(value, type as never)).toBeDefined();
  });
});
