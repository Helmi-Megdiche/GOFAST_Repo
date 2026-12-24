import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { withoutMarks, type ColumnKind, type ReportTables } from "./report-tables";

// BO-17 T31: the PDF of A29. The API only lays out what it is sent: the tables of the screen, as texts.

export type ReportPdfRequest = components["schemas"]["ReportPdfRequest"];

/** `maxLength` of a cell in the contract. */
const CELL_MAX = 200;
const shorten = (text: string) =>
  text.length > CELL_MAX ? `${text.slice(0, CELL_MAX - 1)}…` : text;
const FIGURES: ColumnKind[] = ["count", "rate", "money", "average"];

export function reportPdfRequest(
  report: ReportPdfRequest["report"],
  lang: Locale,
  period: { from: string; to: string; generated_at: string },
  tables: ReportTables,
  note: string,
): ReportPdfRequest {
  const { from, to, generated_at } = period;
  return {
    report,
    lang,
    from,
    to,
    generated_at,
    tables: tables.map((table) => ({
      title: table.title,
      columns: table.columns.map((c) => ({ label: c.label, numeric: FIGURES.includes(c.kind) })),
      rows: table.rows.map((row) => row.map((cell) => shorten(withoutMarks(cell.text)))),
    })),
    note: withoutMarks(note),
  };
}

export type PdfAnswer = { status: "ok"; blob: Blob } | { status: "unauthorized" | "failed" };

/** POST /v1/reports/pdf. */
export async function fetchReportPdf(
  client: ApiClient,
  body: ReportPdfRequest,
): Promise<PdfAnswer> {
  try {
    const { data, response } = await client.POST("/v1/reports/pdf", { body, parseAs: "blob" });
    if (response.ok && data !== undefined) return { status: "ok", blob: data as unknown as Blob };
    return { status: response.status === 401 ? "unauthorized" : "failed" };
  } catch {
    return { status: "failed" };
  }
}
