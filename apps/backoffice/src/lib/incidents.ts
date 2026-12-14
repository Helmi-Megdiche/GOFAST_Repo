import { hasAccess, tunisTimeToUtc, type BackofficeRole } from "@fastgo/domain";

// 26c-5 BO-08 BO-09 DR09 DR10: A09, the failed pickups. The tab is in the address (`?tab=`).
// TODO(#26 plan 26c-5): the "Remises ratées" tab (`deliveries`) waits for its read route (GET /v1/parcels?status=delivery_failed, not in
// the contract yet). It is not rendered and not parsed until then.

export type IncidentTab = "pickups";

export function incidentTab(_params: URLSearchParams): IncidentTab {
  return "pickups";
}

/** DR10: the API's x-roles for POST /reschedule (agent, operations, logistics, admin). Only a failed pickup can be given a new window. */
export const canReschedule = (role: BackofficeRole, status: string): boolean =>
  status === "pickup_failed" && hasAccess(role, ["DR10"]);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * The window typed on the screen (a Tunis date and two Tunis times) as two UTC instants. Only the shape is checked here: whether the window
 * is valid (ends after it starts, not over, before the delivery slot) is the server's rule, and its 422 is shown.
 */
export function rescheduleWindow(
  date: string,
  start: string,
  end: string,
): { start_at: string; end_at: string } | null {
  const d = DATE.exec(date);
  if (!d || !TIME.test(start) || !TIME.test(end)) return null;
  const [year, month, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const noon = new Date(Date.UTC(year, month - 1, day, 12));
  if (noon.getUTCMonth() !== month - 1 || noon.getUTCDate() !== day) return null;
  const at = (time: string) => new Date(tunisTimeToUtc(noon.getTime(), 0, time)).toISOString();
  return { start_at: at(start), end_at: at(end) };
}
