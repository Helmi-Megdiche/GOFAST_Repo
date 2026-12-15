import { describe, expect, it } from "vitest";
import { messages } from "@fastgo/i18n";
import {
  ORDER_STATUSES,
  filtersToApiQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  parseOrderFilters,
  toggleStatus,
  withFilters,
} from "./order-filters";

// 26c-1 BO-03 DR03: the URL is the source of truth of the list. Pure parser: what the address bar says becomes a query, never the reverse.

const parse = (search: string) => parseOrderFilters(new URLSearchParams(search));

describe("parseOrderFilters", () => {
  it("an empty address is the first page with no filter", () => {
    expect(parse("")).toEqual({
      status: [],
      from: null,
      to: null,
      tracking: null,
      trackingRaw: null,
      cursors: [],
      errors: { tracking: false, range: false },
    });
  });

  it("keeps the repeated status values in the order of the states, drops unknown and duplicate ones", () => {
    expect(parse("status=delivered&status=nope&status=received&status=delivered").status).toEqual([
      "received",
      "delivered",
    ]);
  });

  it("accepts a real calendar date only", () => {
    const f = parse("from=2026-12-01&to=2026-02-30");
    expect(f.from).toBe("2026-12-01");
    expect(f.to).toBeNull();
    expect(parse("from=01/12/2026").from).toBeNull();
  });

  it("flags an end date before the start date and sends neither", () => {
    const f = parse("from=2026-12-10&to=2026-12-01");
    expect(f.errors.range).toBe(true);
    expect(filtersToApiQuery(f)).toEqual({});
  });

  it("normalizes a tracking number and flags a malformed one", () => {
    expect(parse("tracking=%20fg-7k4m-2qxp").tracking).toBe("FG-7K4M-2QXP");
    const bad = parse("tracking=FG-12");
    expect(bad.tracking).toBeNull();
    expect(bad.errors.tracking).toBe(true);
    expect(bad.trackingRaw).toBe("FG-12"); // kept for the field, never sent
    expect(filtersToApiQuery(bad)).toEqual({});
    expect(withFilters(bad, { status: ["received"] }).trackingRaw).toBeNull();
  });

  it("keeps the cursor stack in the order of the address and ignores empty ones", () => {
    expect(parse("cursor=a1&cursor=&cursor=b2").cursors).toEqual(["a1", "b2"]);
  });
});

describe("the query of the API", () => {
  it("sends only what is set, and the last cursor of the stack", () => {
    const f = parse(
      "status=received&status=confirmed&from=2026-12-01&tracking=FG-7K4M-2QXP&cursor=a1&cursor=b2",
    );
    expect(filtersToApiQuery(f)).toEqual({
      status: ["received", "confirmed"],
      from: "2026-12-01",
      tracking: "FG-7K4M-2QXP",
      cursor: "b2",
    });
  });
  it("is empty with no filter", () => {
    expect(filtersToApiQuery(parse(""))).toEqual({});
  });
});

describe("writing the address back", () => {
  it("round-trips", () => {
    const search =
      "status=received&status=delivered&from=2026-12-01&to=2026-12-09&tracking=FG-7K4M-2QXP&cursor=a1&cursor=b2";
    expect(filtersToSearch(parse(search))).toBe(search);
  });
  it("an empty filter writes nothing", () => {
    expect(filtersToSearch(parse(""))).toBe("");
  });
  it("changing a filter goes back to the first page", () => {
    const f = parse("status=received&cursor=a1");
    expect(withFilters(f, { from: "2026-12-01" }).cursors).toEqual([]);
  });
  it("toggles a status on and off", () => {
    const f = parse("status=received");
    expect(toggleStatus(f, "delivered").status).toEqual(["received", "delivered"]);
    expect(toggleStatus(f, "received").status).toEqual([]);
  });
  it("next pushes the cursor, previous pops it", () => {
    const first = parse("status=received");
    const second = goNext(first, "a1");
    expect(second.cursors).toEqual(["a1"]);
    const third = goNext(second, "b2");
    expect(filtersToSearch(third)).toBe("status=received&cursor=a1&cursor=b2");
    expect(goPrevious(third).cursors).toEqual(["a1"]);
    expect(goPrevious(goPrevious(third)).cursors).toEqual([]);
    expect(goPrevious(first).cursors).toEqual([]);
  });
});

describe("the list of states", () => {
  it("has a label in every language for every state of the order", () => {
    for (const locale of ["fr", "en", "ar"] as const) {
      const labels = messages[locale].orders.status;
      for (const status of ORDER_STATUSES)
        expect(labels[status], `${locale} ${status}`).toBeTruthy();
      expect(Object.keys(labels).sort()).toEqual([...ORDER_STATUSES].sort());
    }
  });
});
