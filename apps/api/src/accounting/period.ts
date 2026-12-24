import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";

/** PROVISIONAL (INV6, team value, the cahier sets none): the longest period of one read, in days, both ends included. */
export const MAX_PERIOD_DAYS = 366;

/** What the contract cannot say of `from` and `to`: real days, `to` not before `from`, at most `MAX_PERIOD_DAYS`. */
export function checkPeriod(from: string, to: string): void {
  const first = dayNumber(from);
  if (first === null)
    throw new ApiError("VALIDATION_FAILED", [{ name: "from", reason: "invalid" }]);
  const last = dayNumber(to);
  if (last === null || last < first)
    throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "invalid" }]);
  if (last - first + 1 > MAX_PERIOD_DAYS)
    throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "tooLong" }]);
}
