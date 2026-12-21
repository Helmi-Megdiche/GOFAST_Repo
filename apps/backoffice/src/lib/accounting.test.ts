import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  ACCOUNTING_EXPORT_MAX_DAYS,
  currentMonthPeriod,
  downloadAccounting,
  exportFileName,
  periodProblem,
} from "./accounting";

describe("FIN-09 the period of the accountant export, days in Africa/Tunis, both included", () => {
  it("FIN-09 the cap is 366 days, both ends counted", () => {
    expect(ACCOUNTING_EXPORT_MAX_DAYS).toBe(366);
    expect(periodProblem("2026-01-01", "2026-12-31")).toBeNull(); // 365
    expect(periodProblem("2026-01-01", "2027-01-01")).toBeNull(); // 366
    expect(periodProblem("2026-01-01", "2027-01-02")).toBe("tooLong"); // 367
  });
  it("FIN-09 a leap year is 366 days", () => {
    expect(periodProblem("2028-01-01", "2028-12-31")).toBeNull();
    expect(periodProblem("2028-01-01", "2029-01-01")).toBe("tooLong");
  });
  it("FIN-09 one day is a period; to before from and a date that does not exist are refused", () => {
    expect(periodProblem("2026-12-01", "2026-12-01")).toBeNull();
    expect(periodProblem("2026-12-02", "2026-12-01")).toBe("order");
    expect(periodProblem("2026-02-30", "2026-03-01")).toBe("badDate");
    expect(periodProblem("", "2026-03-01")).toBe("badDate");
    expect(periodProblem("2026-03-01", "01/04/2026")).toBe("badDate");
  });
  it("FIN-09 the default is the current month, the 1st to today", () => {
    expect(currentMonthPeriod("2026-12-21")).toEqual({ from: "2026-12-01", to: "2026-12-21" });
  });
  it("FIN-09 the file name comes from Content-Disposition, else it is built the same way", () => {
    const args = ["payments", "2026-12-01", "2026-12-21"] as const;
    expect(exportFileName('attachment; filename="x.csv"', ...args)).toBe("x.csv");
    expect(exportFileName(null, ...args)).toBe("gofast-payments-2026-12-01-2026-12-21.csv");
    expect(exportFileName("attachment", ...args)).toBe("gofast-payments-2026-12-01-2026-12-21.csv");
  });
});

describe("FIN-09 DR26 GET /v1/accounting-export", () => {
  const run = (response: Response) => {
    const send = vi.fn(async (_: Request) => response);
    const client = createApiClient({ fetch: send, baseUrl: "http://x.test" });
    return downloadAccounting(client, "refunds", "2026-12-01", "2026-12-02").then((answer) => ({
      answer,
      url: new URL(send.mock.calls[0]![0].url),
    }));
  };
  const refused = (status: number, ...fields: { name: string; reason: string }[]) =>
    new Response(JSON.stringify({ error: { code: "X", fields } }), {
      status,
      headers: { "content-type": "application/json" },
    });

  it("FIN-09 sends kind, from and to and gives the file", async () => {
    const { answer, url } = await run(
      new Response("a,b\r\n", {
        headers: {
          "content-type": "text/csv",
          "content-disposition": 'attachment; filename="f.csv"',
        },
      }),
    );
    expect(url.pathname).toBe("/v1/accounting-export");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      kind: "refunds",
      from: "2026-12-01",
      to: "2026-12-02",
    });
    expect(answer).toMatchObject({ status: "ok", fileName: "f.csv" });
    expect(answer.status === "ok" && (await answer.blob.text())).toBe("a,b\r\n");
  });
  it("FIN-09 a 400 on the period is named for the field; other refusals are a failure", async () => {
    expect((await run(refused(400, { name: "to", reason: "tooLong" }))).answer).toEqual({
      status: "period",
      problem: "tooLong",
    });
    expect((await run(refused(400, { name: "to", reason: "invalid" }))).answer).toEqual({
      status: "period",
      problem: "order",
    });
    expect((await run(refused(400, { name: "kind", reason: "invalid" }))).answer).toEqual({
      status: "failed",
    });
    expect((await run(refused(401))).answer).toEqual({ status: "unauthorized" });
    expect((await run(refused(403))).answer).toEqual({ status: "failed" });
    expect((await run(refused(503))).answer).toEqual({ status: "failed" });
  });
});
