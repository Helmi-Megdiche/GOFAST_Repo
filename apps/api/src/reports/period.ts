import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";
import { PROVISIONAL } from "../provisional.ts";

/** The same three refusals for every report of a period: the back office's, and the merchant's returns (PRO-09). */
export function checkPeriod({ from, to }: { from: string; to: string }): void {
  const first = dayNumber(from);
  if (first === null)
    throw new ApiError("VALIDATION_FAILED", [{ name: "from", reason: "invalid" }]);
  const last = dayNumber(to);
  if (last === null || last < first)
    throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "invalid" }]);
  if (last - first + 1 > PROVISIONAL.reportMaxPeriodDays)
    throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "tooLong" }]);
}
