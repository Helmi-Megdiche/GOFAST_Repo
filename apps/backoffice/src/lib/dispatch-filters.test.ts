import { describe, expect, it } from "vitest";
import {
  SERVICES,
  filtersToQueueQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  parseDispatchFilters,
  select,
  withFilters,
} from "./dispatch-filters";

// 26c-4 BO-06 DR07: the filters of A06 in the address.
const Z = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
const O = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
const parse = (q: string) => parseDispatchFilters(new URLSearchParams(q));

describe("BO-06 parseDispatchFilters", () => {
  it("reads zone, service, cursors and order", () => {
    expect(parse(`zone=${Z}&service=express&cursor=a&cursor=b&order=${O}`)).toEqual({
      zone: Z,
      service: "express",
      cursors: ["a", "b"],
      order: O,
    });
  });
  it("drops what is not a uuid or not a service of the contract", () => {
    expect(parse("zone=lac&service=fast&order=1&cursor=")).toEqual({
      zone: null,
      service: null,
      cursors: [],
      order: null,
    });
  });
  it("knows every service of the contract", () => {
    expect(SERVICES).toEqual(["express", "standard", "scheduled"]);
  });
});

describe("BO-06 query and address", () => {
  it("sends zone, service and the last cursor only, never the order", () => {
    expect(
      filtersToQueueQuery(parse(`zone=${Z}&service=standard&cursor=a&cursor=b&order=${O}`)),
    ).toEqual({
      zone: Z,
      service: "standard",
      cursor: "b",
    });
  });
  it("writes the address back", () => {
    const f = parse(`service=express&cursor=a&order=${O}`);
    expect(filtersToSearch(f)).toBe(`service=express&cursor=a&order=${O}`);
    expect(filtersToSearch(parse(""))).toBe("");
  });
  it("a change of filter goes to the first page and drops the order", () => {
    const f = parse(`cursor=a&order=${O}`);
    expect(withFilters(f, { service: "express" })).toMatchObject({
      cursors: [],
      order: null,
      service: "express",
    });
  });
  it("pages and selection", () => {
    const f = parse("");
    expect(goNext(f, "c1").cursors).toEqual(["c1"]);
    expect(goPrevious(goNext(f, "c1")).cursors).toEqual([]);
    expect(select(f, O).order).toBe(O);
    expect(goNext(select(f, O), "c1").order).toBeNull();
  });
});
