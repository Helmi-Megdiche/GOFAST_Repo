import type { components } from "@fastgo/contract";
import type { ApiClient } from "./api";

// FIN-09 (INV6): the accountant export of A24, one CSV per kind of record for a period.

export type ExportKind = components["schemas"]["AccountingExportKind"];
export const EXPORT_KINDS = [
  "invoices",
  "creditNotes",
  "payments",
  "refunds",
] as const satisfies readonly ExportKind[];

/** PROVISIONAL, mirrors the API cap (INV6). Days of the period, both ends counted. */
export const ACCOUNTING_EXPORT_MAX_DAYS = 366;

export type PeriodProblem = "badDate" | "order" | "tooLong";

/** A real calendar date (YYYY-MM-DD) as a day number, else null. */
function dayNumber(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed.getTime() / 86_400_000;
}

/** Checked before any call; the API checks again. */
export function periodProblem(from: string, to: string): PeriodProblem | null {
  const first = dayNumber(from);
  const last = dayNumber(to);
  if (first === null || last === null) return "badDate";
  if (last < first) return "order";
  return last - first + 1 > ACCOUNTING_EXPORT_MAX_DAYS ? "tooLong" : null;
}

/** The 1st of the month to today; `today` is a Tunis calendar date. */
export const currentMonthPeriod = (today: string): { from: string; to: string } => ({
  from: `${today.slice(0, 8)}01`,
  to: today,
});

export function exportFileName(
  disposition: string | null,
  kind: ExportKind,
  from: string,
  to: string,
): string {
  const named = /filename="([^"]+)"/.exec(disposition ?? "")?.[1];
  return named ?? `gofast-${kind}-${from}-${to}.csv`;
}

export type DownloadAnswer =
  | { status: "ok"; blob: Blob; fileName: string }
  | { status: "period"; problem: PeriodProblem }
  | { status: "unauthorized" | "failed" };

type ErrorBody = { error?: { fields?: { name?: string; reason?: string }[] } };

/** GET /v1/accounting-export. */
export async function downloadAccounting(
  client: ApiClient,
  kind: ExportKind,
  from: string,
  to: string,
): Promise<DownloadAnswer> {
  try {
    const { data, error, response } = await client.GET("/v1/accounting-export", {
      params: { query: { kind, from, to } },
      parseAs: "blob",
    });
    if (response.ok && data !== undefined)
      return {
        status: "ok",
        blob: data as unknown as Blob,
        fileName: exportFileName(response.headers.get("content-disposition"), kind, from, to),
      };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 400) {
      const field = (error as ErrorBody | undefined)?.error?.fields?.find((f) => f.name === "to");
      if (field?.reason === "tooLong") return { status: "period", problem: "tooLong" };
      if (field?.reason === "invalid") return { status: "period", problem: "order" };
    }
    return { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}
