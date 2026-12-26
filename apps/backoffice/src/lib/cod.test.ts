import { describe, expect, it, vi } from "vitest";
import {
  latestTuesday,
  nextTuesday,
  parsePayoutFilters,
  payoutFiltersToSearch,
  payoutQuery,
  preparePayouts,
  statementCsv,
  statementSums,
  canPayOut,
  canReadPayouts,
  type CodBalanceItem,
  type CodPayoutDetail,
} from "./cod";

describe("D10 the Tuesday of a payout, in Africa/Tunis", () => {
  it("is the latest Tuesday today or before, and the next one today or after", () => {
    expect(latestTuesday("2026-12-22")).toBe("2026-12-22"); // a Tuesday
    expect(nextTuesday("2026-12-22")).toBe("2026-12-22");
    expect(latestTuesday("2026-12-21")).toBe("2026-12-15"); // Monday
    expect(nextTuesday("2026-12-23")).toBe("2026-12-29");
    expect(latestTuesday("2027-01-04")).toBe("2026-12-29");
  });
});

describe("DR30 rights and filters", () => {
  it("only the accountant prepares and transfers", () => {
    expect(canPayOut("accountant")).toBe(true);
    expect(canPayOut("admin")).toBe(false);
    expect(canReadPayouts("admin")).toBe(true);
    expect(canReadPayouts("agent")).toBe(false);
  });
  it("keeps the chip in the address", () => {
    const f = parsePayoutFilters(new URLSearchParams("vue=offset"));
    expect(payoutQuery(f, "c1")).toEqual({ status: "offset", company_id: "c1" });
    expect(payoutFiltersToSearch(f)).toBe("vue=offset");
    expect(payoutQuery(parsePayoutFilters(new URLSearchParams("")))).toEqual({});
  });
});

const item = (id: string): CodBalanceItem => ({
  company_id: id,
  company_name: id,
  parcel_count: 1,
  collected_millimes: 1000,
});

describe("FIN-08 preparing the payouts one company at a time", () => {
  const ok = { status: "ok", item: {} as CodPayoutDetail } as const;
  it("skips what is prepared or empty, keeps the key of a cut call for the retry", async () => {
    const keys = new Map<string, string>();
    const sent: [string, string][] = [];
    let cut = true;
    const send = (i: CodBalanceItem, key: string) => {
      sent.push([i.company_id, key]);
      if (i.company_id === "b" && cut) return Promise.resolve({ status: "unavailable" } as const);
      if (i.company_id === "c")
        return Promise.resolve({ status: "refused", refusal: "alreadyPrepared" } as const);
      if (i.company_id === "d")
        return Promise.resolve({ status: "refused", refusal: "nothingToPay" } as const);
      return Promise.resolve(ok);
    };
    const run = (items: CodBalanceItem[]) =>
      preparePayouts({ items, payoutOn: "2026-12-22", keys, send, onProgress: () => {} });
    const first = await run(["a", "b", "c", "d"].map(item));
    expect(first.prepared.map((i) => i.company_id)).toEqual(["a"]);
    expect(first.skipped.map((i) => i.company_id)).toEqual(["c", "d"]);
    expect(first.failed.map((f) => f.item.company_id)).toEqual(["b"]);
    expect(first.unauthorized).toBe(false);
    cut = false;
    await run(first.failed.map((f) => f.item));
    expect(sent.filter(([c]) => c === "b")[1]![1]).toBe(sent.filter(([c]) => c === "b")[0]![1]);
    expect(new Set(sent.map(([, k]) => k)).size).toBe(4);
  });
  it("stops at a 401, and when asked to", async () => {
    const send = vi.fn(() => Promise.resolve({ status: "unauthorized" } as const));
    const result = await preparePayouts({
      items: [item("a"), item("b")],
      payoutOn: "2026-12-22",
      keys: new Map(),
      send,
      onProgress: () => {},
    });
    expect(result.unauthorized).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const none = await preparePayouts({
      items: [item("a")],
      payoutOn: "2026-12-22",
      keys: new Map(),
      send,
      onProgress: () => {},
      stopped: () => true,
    });
    expect(none.prepared).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

const detail: CodPayoutDetail = {
  id: "11111111-2222-4333-8444-555555555555",
  company_id: "c",
  company_name: "Boutique Yasmine",
  payout_on: "2026-12-22",
  period_from: "2026-12-15",
  period_to: "2026-12-21",
  status: "prepared",
  parcel_count: 2,
  collected_millimes: 148_501,
  fees_millimes: 0,
  deducted_millimes: 48_500,
  net_millimes: 100_001,
  prepared_at: "2026-12-22T08:00:00Z",
  transferred_on: null,
  transfer_reference: null,
  lines: [
    {
      parcel_id: "p1",
      barcode: "B1",
      tracking_number: "FG-7K4M-2QXP",
      delivered_at: "2026-12-18T23:30:00Z",
      cod_millimes: 100_000,
      collected_millimes: 100_001,
      fee_millimes: 0,
    },
    {
      parcel_id: "p2",
      barcode: "B2",
      tracking_number: "FG-3H9R-5WLD",
      delivered_at: "2026-12-19T10:00:00Z",
      cod_millimes: 48_500,
      collected_millimes: 48_500,
      fee_millimes: 0,
    },
  ],
  deductions: [
    {
      invoice_id: "i1",
      invoice_number: "FAC-2026-0000007",
      due_on: "2026-12-01",
      amount_millimes: 48_500,
    },
  ],
};

describe("R707 the statement", () => {
  it("adds up to the millime, and says when it does not", () => {
    expect(statementSums(detail)).toEqual({
      cod: 148_500,
      collected: 148_501,
      fees: 0,
      deducted: 48_500,
      net: 100_001,
      consistent: true,
    });
    expect(statementSums({ ...detail, net_millimes: 100_000 }).consistent).toBe(false);
    expect(statementSums({ ...detail, deductions: [] }).consistent).toBe(false);
  });
  it("builds a CSV of the lines and deductions with guarded cells", () => {
    const csv = statementCsv(
      {
        ...detail,
        collected_millimes: 1_148_501,
        company_name: "=Rim",
        lines: [{ ...detail.lines[0]!, tracking_number: "=1+1" }, detail.lines[1]!],
      },
      {
        locale: "fr",
        head: { company: "Commerçant", date: "Mardi" },
        parcels: ["Colis", "Code-barres", "Livré le", "COD demandé", "Encaissé", "Frais"],
        deductions: ["Facture", "Échéance", "Montant"],
        totals: { collected: "Encaissé", fees: "Frais", deducted: "Déduit", net: "Net" },
      },
    );
    const rows = csv.slice(0, -2).split("\r\n");
    expect(rows.slice(0, 3)).toEqual(["\uFEFFCommerçant;'=Rim", `Mardi;${detail.payout_on}`, ""]);
    expect(rows[3]).toBe("Colis;Code-barres;Livré le;COD demandé;Encaissé;Frais");
    // Two parcels of one order share the tracking number: the barcode tells them apart (R707).
    expect(rows[4]).toBe(
      `'=1+1;${detail.lines[0]!.barcode};2026-12-19 00:30;100,000;100,001;0,000`,
    );
    expect(rows).toContain(`FAC-2026-0000007;2026-12-01;48,500`);
    expect(rows).toContain(`Encaissé;1148,501`);
    expect(rows.at(-1)).toBe(`Net;100,001`);
  });
});
