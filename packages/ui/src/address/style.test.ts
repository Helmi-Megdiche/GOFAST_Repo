import { describe, expect, it } from "vitest";
import { nameExpression, nameKeys } from "./style";

describe("CMD-02: the names on the map", () => {
  it("are in the page's language first, the local name last", () => {
    expect(nameKeys("fr")).toEqual(["name:fr", "name"]);
    expect(nameKeys("ar")).toEqual(["name:ar", "name"]);
    expect(nameKeys("en")).toEqual(["name:en", "name:fr", "name"]);
  });

  it("the style tries the same keys", () => {
    expect(nameExpression("fr")).toEqual(["coalesce", ["get", "name:fr"], ["get", "name"]]);
  });
});
