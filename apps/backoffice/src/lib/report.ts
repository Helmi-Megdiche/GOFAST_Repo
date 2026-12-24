import { failureOf, type Failure } from "./answers";
import type { PeriodFault } from "./period";

// BO-17 (A29): what the three reports of the screen read alike.

export type ReportAnswer<T> =
  { status: "ok"; report: T } | { status: "period"; fault: PeriodFault } | Failure;

type ErrorBody = { error?: { fields?: { name?: string; reason?: string }[] } };

/** One GET /v1/reports/*: the report, the period field the API refused, or the failure of the read. */
export async function readReport<T>(
  get: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<ReportAnswer<T>> {
  try {
    const { data, error, response } = await get();
    if (response.ok && data) return { status: "ok", report: data };
    if (response.status === 400) {
      const refused = (error as ErrorBody | undefined)?.error?.fields?.[0];
      if (refused?.name === "from" || refused?.name === "to") {
        const onTo = refused.name === "to";
        const problem =
          onTo && refused.reason === "tooLong"
            ? "tooLong"
            : onTo && refused.reason === "invalid"
              ? "order"
              : "badDate";
        return { status: "period", fault: { field: refused.name, problem } };
      }
    }
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}
