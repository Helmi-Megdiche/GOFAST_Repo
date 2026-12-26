import {
  claimReportDeadlineMs,
  type Finding,
  findingProblem,
  hasReportDelay,
} from "@fastgo/domain";
import { ApiError, type FieldError } from "../http/errors.ts";

// R801 (T48) at the opening of a claim, for the client and for staff. The rule is the domain's (claims/report-delay.ts); this file only
// says which answer each refusal gets.

/** The dates of the order that R801 counts from, as `core.claim_report_facts` gives them. */
export type ReportDates = {
  orderedAt: Date;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  lossValidatedAt: Date | null;
  /** The hours the order keeps to report a damage or a loss. */
  reportDelayHours: number;
};

/** What a damage or a loss claim states. `judge` runs in the transaction of the insert: it throws the refusal, or gives the reason to keep. */
export type Report = {
  finding: Finding;
  judge: (dates: ReportDates | null) => { lateReason: string | null };
};

/** A range no statement is outside of: only `invalid` can come back. */
const ANY_TIME = { atMs: Number.MAX_SAFE_INTEGER, earliestMs: Number.MIN_SAFE_INTEGER };

/** The 400s on `found_on` and `found_time` (`category` is a known one). */
export function findingFields(body: {
  category: string;
  found_on?: string;
  found_time?: string;
}): FieldError[] {
  const { category, found_on: on, found_time: time } = body;
  if (!hasReportDelay(category))
    return [
      ...(on === undefined ? [] : [{ name: "found_on", reason: "notAllowed" }]),
      ...(time === undefined ? [] : [{ name: "found_time", reason: "notAllowed" }]),
    ];
  if (on === undefined) return [{ name: "found_on", reason: "required" }];
  const invalid = (finding: Finding) => findingProblem(finding, ANY_TIME) === "invalid";
  return [
    ...(invalid({ foundOn: on, foundTime: null }) ? [{ name: "found_on", reason: "invalid" }] : []),
    // Any real day: only the hour is judged here.
    ...(time !== undefined && invalid({ foundOn: "2000-01-01", foundTime: time })
      ? [{ name: "found_time", reason: "invalid" }]
      : []),
  ];
}

const refused = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);

/**
 * What to write for a `damage` or a `loss` (undefined for another category). `lateReason` is the one staff stated, null for a client:
 * a late claim is taken only with it, and it is kept only when the claim is late.
 */
export function reportOf(
  body: { category: string; found_on?: string; found_time?: string },
  lateReason: string | null,
  at: Date,
  /** When the customer reported it: the delay is judged against this, the future against `at`. */
  reportedAt: Date = at,
): Report | undefined {
  if (!hasReportDelay(body.category)) return undefined;
  const finding: Finding = { foundOn: body.found_on!, foundTime: body.found_time ?? null };
  return {
    finding,
    judge: (dates) => {
      if (!dates) throw refused("order_code", "orderNotFound");
      const problem = findingProblem(finding, {
        atMs: at.getTime(),
        earliestMs: (dates.pickedUpAt ?? dates.orderedAt).getTime(),
      });
      if (problem) throw refused("found_on", problem);
      const until = claimReportDeadlineMs(
        {
          category: body.category,
          finding,
          deliveredAtMs: dates.deliveredAt?.getTime() ?? null,
          lossValidatedAtMs: dates.lossValidatedAt?.getTime() ?? null,
        },
        dates.reportDelayHours,
      );
      if (until === null || reportedAt.getTime() <= until) return { lateReason: null };
      if (lateReason === null) throw refused("found_on", "reportedLate");
      return { lateReason };
    },
  };
}
