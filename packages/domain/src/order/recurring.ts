import { tunisDayOf, tunisTimeToUtc } from "./slots";

/**
 * CMD-11, R205: a recurring order (PROVISIONAL, the cahier only says "commandes récurrentes"). Its days are chosen weekdays
 * (1 Monday to 7 Sunday) at one pickup window, "HH:MM" in Tunis time. All instants are arguments (RV-08).
 */
export type RecurringSchedule = {
  weekdays: readonly number[];
  pickupStart: string;
  pickupEnd: string;
};
export type RecurringDay = { day: string; startAt: string; endAt: string };

/** The worker makes the order of a day this long before its pickup starts. */
export const RECURRING_LEAD_MS = 24 * 3_600_000;
/** The most live recurring orders one customer or company has. */
export const RECURRING_MAX = 20;

/** The first day whose pickup starts strictly after `afterMs`. `weekdays` holds at least one day of 1 to 7. */
export function nextRecurringDay(schedule: RecurringSchedule, afterMs: number): RecurringDay {
  for (let offset = 0; offset <= 7; offset += 1) {
    const start = tunisTimeToUtc(afterMs, offset, schedule.pickupStart);
    const day = tunisDayOf(start);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
    if (start > afterMs && schedule.weekdays.includes(weekday))
      return {
        day,
        startAt: new Date(start).toISOString(),
        endAt: new Date(tunisTimeToUtc(afterMs, offset, schedule.pickupEnd)).toISOString(),
      };
  }
  throw new Error("a recurring schedule needs a weekday from 1 to 7");
}

/** What the customer agreed to: the total and the three announced fees (null: the fee is not set). */
export type AgreedPrice = {
  totalMillimes: number;
  retryFeeMillimes: number | null;
  returnFeeMillimes: number | null;
  travelFeeMillimes: number | null;
};

/** R205: all four equal. A difference, up or down, needs a new yes. */
export const samePrice = (agreed: AgreedPrice, now: AgreedPrice): boolean =>
  agreed.totalMillimes === now.totalMillimes &&
  agreed.retryFeeMillimes === now.retryFeeMillimes &&
  agreed.returnFeeMillimes === now.returnFeeMillimes &&
  agreed.travelFeeMillimes === now.travelFeeMillimes;
