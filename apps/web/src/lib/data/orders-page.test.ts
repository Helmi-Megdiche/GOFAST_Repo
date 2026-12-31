import { describe, expect, it } from "vitest";
import {
  buildOrdersPage,
  periodOf,
  recentMonths,
  trackingSearched,
  type OrderRow,
} from "./orders-page";

/** RC1 (ESP-04): the period a merchant's order list reads. Africa/Tunis is UTC+1. */
const NOW = new Date("2026-12-22T10:00:00Z");

describe("periodOf", () => {
  it("asks from the last day of the previous month, as a Tunis month starts at 23:00 UTC", () => {
    const november = periodOf("2026-11", NOW);
    expect([november.from, november.to]).toEqual(["2026-10-31", "2026-11-30"]);
    expect(november.includes("2026-10-31T22:59:59Z")).toBe(false);
    expect(november.includes("2026-10-31T23:30:00Z")).toBe(true);
    expect(november.includes("2026-11-30T22:30:00Z")).toBe(true);
    expect(november.includes("2026-11-30T23:30:00Z")).toBe(false);
  });

  it("crosses a year and handles February", () => {
    expect(periodOf("2027-01", NOW)).toMatchObject({ from: "2026-12-31", to: "2027-01-31" });
    expect(periodOf("2027-02", NOW)).toMatchObject({ from: "2027-01-31", to: "2027-02-28" });
    expect(periodOf("2028-02", NOW)).toMatchObject({ from: "2028-01-31", to: "2028-02-29" });
  });

  it("with no month, is the last 30 Tunis days, today included", () => {
    const last = periodOf(null, NOW);
    // Tunis 23 November to 22 December: the first day starts on the 22nd at 23:00 UTC.
    expect([last.from, last.to]).toEqual(["2026-11-22", "2026-12-22"]);
    expect(last.includes("2026-11-22T22:30:00Z")).toBe(false);
    expect(last.includes("2026-11-22T23:30:00Z")).toBe(true);
    expect(last.includes("2026-12-22T09:00:00Z")).toBe(true);
  });

  it("counts today in Tunis, also between 23:00 and midnight UTC", () => {
    expect(periodOf(null, new Date("2026-12-31T23:30:00Z"))).toMatchObject({
      from: "2026-12-02",
      to: "2027-01-01",
    });
  });
});

describe("recentMonths", () => {
  it("lists 24 months, newest first, from the Tunis month of now", () => {
    const months = recentMonths(new Date("2026-12-31T23:30:00Z"));
    expect(months).toHaveLength(24);
    expect(months.slice(0, 2)).toEqual(["2027-01", "2026-12"]);
    expect(months.at(-1)).toBe("2025-02");
  });
});

describe("buildOrdersPage for a bounded list", () => {
  const row = (n: number, over: Partial<OrderRow> = {}): OrderRow => ({
    code: `CODE-${n}`,
    recipientName: `Client ${n}`,
    service: "express",
    status: "confirmed",
    createdAt: `2026-12-01T10:00:${String(59 - n).padStart(2, "0")}Z`,
    totalMillimes: 1000,
    codTotalMillimes: 0,
    ...over,
  });
  const all = { filter: "all", month: null, q: "", page: 1 } as const;
  const rows = Array.from({ length: 27 }, (_, i) => row(i));

  it("pages by the size asked", () => {
    const page = buildOrdersPage(rows, { ...all, page: 2 }, { pageSize: 25 });
    expect(page.rows.map((r) => r.code)).toEqual(["CODE-25", "CODE-26"]);
    expect(page.pages).toBe(2);
  });

  it("adds an order found outside the period: it passes the month, not the status chip, and is not counted as the period's", () => {
    const old = row(99, { code: "FG-5A1C-0002", createdAt: "2025-01-01T00:00:00Z" });
    const query = { ...all, month: "2026-12", q: "fg 5a1c 0002" };
    const found = buildOrdersPage(rows, query, { found: old });
    expect(found.rows.map((r) => r.code)).toEqual(["FG-5A1C-0002"]);
    expect(found.accountTotal).toBe(27);
    expect(found.inProgressCount).toBe(27);
    expect(buildOrdersPage(rows, { ...query, filter: "delivered" }, { found: old }).total).toBe(0);
  });
});

describe("trackingSearched", () => {
  it.each(["FG-5A1C-0002", "fg-5a1c-0002", "FG5A1C0002", " fg 5a1c 0002 ", "fg-5a1c 0002"])(
    "reads %j as the full number",
    (q) => expect(trackingSearched(q)).toBe("FG-5A1C-0002"),
  );
  it.each(["", "FG-5A1C", "5A1C-0002", "Client Test", "FG-5A1C-00021"])(
    "leaves %j to the search in the period",
    (q) => expect(trackingSearched(q)).toBeNull(),
  );
});

describe("R503: buildOrdersPage under deliveryFailed", () => {
  const row = (code: string, over: Partial<OrderRow> = {}): OrderRow => ({
    code,
    recipientName: code,
    service: "express",
    status: "in_transit",
    createdAt: "2026-12-01T10:00:00Z",
    totalMillimes: 1000,
    codTotalMillimes: 0,
    ...over,
  });
  const query = { filter: "deliveryFailed", month: null, q: "", page: 1 } as const;
  const rows = [
    row("FG-5A1C-0001", { deliveryFailed: true }),
    row("FG-5A1C-0002"),
    // 23:30 UTC on 31 October is November in Tunis.
    row("FG-5A1C-0003", { deliveryFailed: true, createdAt: "2026-10-31T23:30:00Z" }),
  ];

  it("keeps the flagged rows only, and does not know how many are in progress", () => {
    const page = buildOrdersPage(rows, query);
    expect(page.rows.map((r) => r.code)).toEqual(["FG-5A1C-0001", "FG-5A1C-0003"]);
    expect(page.inProgressCount).toBeNull();
    expect(buildOrdersPage(rows, { ...query, month: "2026-11" }).rows.map((r) => r.code)).toEqual([
      "FG-5A1C-0003",
    ]);
  });

  it("a searched tracking number that does not match is not added", () => {
    const q = { ...query, q: "FG-5A1C-0002" };
    expect(buildOrdersPage(rows, q, { found: rows[1] }).total).toBe(0);
  });
});

describe("SUI-02: a failed delivery and the chip of failures", () => {
  it("'Échecs et retours' keeps an order under way whose delivery failed", () => {
    const rows: OrderRow[] = [
      {
        code: "FG-5A1C-0001",
        recipientName: "Amel B.",
        service: "standard",
        status: "in_transit",
        createdAt: "2026-11-10T08:00:00Z",
        totalMillimes: 9_000,
        codTotalMillimes: 0,
        deliveryFailed: true,
      },
    ];
    const page = buildOrdersPage(rows, { filter: "failed", month: null, q: "", page: 1 });
    expect(page.rows.map((row) => row.code)).toEqual(["FG-5A1C-0001"]);
  });
});
