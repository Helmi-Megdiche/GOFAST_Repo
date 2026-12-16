import { describe, expect, it } from "vitest";
import {
  clearFilters,
  filtersToApiQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  parseCashFilters,
  select,
  toggleLate,
  toggleStatus,
} from "./cash-filters";

// GH-234 C4 FIN-06 T27: the filters of A22 in the address.
const ID = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03";
const parse = (q: string) => parseCashFilters(new URLSearchParams(q));

describe("cash filters", () => {
  it("reads status in the order of the life of a session, late, the session and the cursors", () => {
    expect(
      parse(`status=closed&status=open&status=nope&late=true&caisse=${ID}&cursor=a&cursor=b`),
    ).toEqual({
      status: ["open", "closed"],
      late: true,
      selected: ID,
      cursors: ["a", "b"],
    });
  });
  it("ignores a session that is not a uuid and a late that is not true", () => {
    expect(parse("caisse=x&late=1")).toMatchObject({ selected: null, late: false });
  });
  it("writes the address back and the API query", () => {
    const f = parse(`status=open&status=closed&late=true&caisse=${ID}&cursor=c1`);
    expect(filtersToSearch(f)).toBe(`status=open&status=closed&late=true&caisse=${ID}&cursor=c1`);
    expect(filtersToApiQuery(f)).toEqual({ status: ["open", "closed"], late: true, cursor: "c1" });
    expect(filtersToApiQuery(parse(""))).toEqual({});
  });
  it("a new filter goes to page 1 and closes the panel", () => {
    const f = parse(`caisse=${ID}&cursor=c1`);
    expect(toggleStatus(f, "closed")).toMatchObject({
      status: ["closed"],
      selected: null,
      cursors: [],
    });
    expect(toggleLate(f)).toMatchObject({ late: true, selected: null, cursors: [] });
    expect(toggleStatus(toggleStatus(f, "closed"), "closed").status).toEqual([]);
    expect(clearFilters(parse("status=open&late=true"))).toMatchObject({ status: [], late: false });
  });
  it("select keeps the page; paging closes the panel", () => {
    const f = parse("cursor=c1");
    expect(select(f, ID)).toMatchObject({ selected: ID, cursors: ["c1"] });
    expect(goNext(select(f, ID), "c2")).toMatchObject({ selected: null, cursors: ["c1", "c2"] });
    expect(goPrevious(f).cursors).toEqual([]);
  });
});
