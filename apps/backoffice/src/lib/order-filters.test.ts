import { describe, expect, it } from "vitest";
import { messages } from "@fastgo/i18n";
import {
  ORDER_STATUSES,
  filtersToApiQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  lateMinutes,
  parseOrderFilters,
  toggleLate,
  toggleStatus,
  toggleUnassigned,
  withFilters,
  minutesToPromise,
  type OrderStatus,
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
      late: false,
      service: null,
      zone: null,
      unassigned: false,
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

describe("SUI-01 GH-272 the late filter", () => {
  it("SUI-01 GH-272 late=1 is read, sent as late=true, written back as late=1, and a new filter keeps it", () => {
    const f = parse("status=confirmed&late=1");
    expect(f.late).toBe(true);
    expect(filtersToApiQuery(f)).toEqual({ status: ["confirmed"], late: true });
    expect(filtersToSearch(f)).toBe("status=confirmed&late=1");
    expect(withFilters(f, { from: "2026-12-01" }).late).toBe(true);
  });

  it("SUI-01 GH-272 anything but 1 is no filter, and the toggle goes back to the first page", () => {
    expect(parse("late=true").late).toBe(false);
    expect(filtersToApiQuery(parse("late=0"))).toEqual({});
    const on = toggleLate(parse("cursor=c1"));
    expect(on.late).toBe(true);
    expect(on.cursors).toEqual([]);
    expect(toggleLate(on).late).toBe(false);
  });
});

describe("SUI-01 GH-272 lateMinutes", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  it("SUI-01 GH-272 counts the minutes past the promise of an open order", () => {
    expect(lateMinutes({ eta_at: "2026-12-15T09:52:00Z", status: "in_transit" }, now)).toBe(8);
    expect(lateMinutes({ eta_at: "2026-12-15T09:59:59Z", status: "in_transit" }, now)).toBe(1);
  });
  it("SUI-01 GH-272 is null with no promise, a promise ahead, or a final state", () => {
    expect(lateMinutes({ eta_at: null, status: "confirmed" }, now)).toBeNull();
    expect(lateMinutes({ eta_at: "2026-12-15T10:30:00Z", status: "in_transit" }, now)).toBeNull();
    expect(lateMinutes({ eta_at: "2026-12-15T10:00:00Z", status: "in_transit" }, now)).toBeNull();
    for (const status of ["delivered", "canceled", "lost"] as const)
      expect(lateMinutes({ eta_at: "2026-12-14T10:00:00Z", status }, now)).toBeNull();
  });
});

describe("BO-03 the offer, zone and no-driver filters", () => {
  const ZONE = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
  const search = `late=1&service=express&zone=${ZONE}&unassigned=1&cursor=c1`;

  it("BO-03 reads them, sends them (service as a list) and writes them after late, before the cursor", () => {
    const f = parse(search);
    expect(filtersToApiQuery(f)).toEqual({
      late: true,
      service: ["express"],
      zone: ZONE,
      unassigned: true,
      cursor: "c1",
    });
    expect(filtersToSearch(f)).toBe(search);
    const next = withFilters(f, { from: "2026-12-01" });
    expect([next.service, next.zone, next.unassigned]).toEqual(["express", ZONE, true]);
  });

  it("BO-03 ignores an unknown service, a zone that is no uuid and unassigned other than 1", () => {
    const f = parse("service=rocket&zone=lac-2&unassigned=true");
    expect([f.service, f.zone, f.unassigned]).toEqual([null, null, false]);
    expect(filtersToApiQuery(f)).toEqual({});
  });

  it("BO-03 the toggle goes back to the first page", () => {
    const on = toggleUnassigned(parse("cursor=c1"));
    expect([on.unassigned, on.cursors]).toEqual([true, []]);
    expect(toggleUnassigned(on).unassigned).toBe(false);
  });
});

describe("BO-03 the delay of an order in the list", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const at = (status: OrderStatus, eta: string | null) =>
    minutesToPromise({ status, eta_at: eta }, now);
  it("is the time left, or the lateness, of an order still going", () => {
    expect(at("in_transit", "2026-12-10T12:22:30Z")).toBe(22);
    expect(at("in_transit", "2026-12-10T11:52:00Z")).toBe(-8);
    expect(at("delivered", "2026-12-10T11:52:00Z")).toBeNull();
    expect(at("pickup_failed", "2026-12-10T13:00:00Z")).toBeNull();
    expect(at("received", null)).toBeNull();
  });
});
