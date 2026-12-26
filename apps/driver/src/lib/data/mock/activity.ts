import { addDays, isDay, isMonth, monthsBetween, tunisDay, weekday } from "../../calendar";
import { now } from "../../clock";
import { readItem } from "../../storage";
import {
  ACTIVITY_FIXTURES,
  NO_VEHICLE,
  VEHICLE_FIXTURES,
  type DriverActivityFixture,
} from "../fixtures/activity";
import type {
  ActivityPort,
  ActivityRefusal,
  ActivityResult,
  DriverAuthPort,
  HistoryMission,
  Planning,
  PlanningDay,
} from "../ports";
import { OFFLINE_KEY, UNAVAILABLE_KEY, readTable, writeTable } from "./tables";

/** The 14 days of the planning (contract `DriverPlanning`). */
const PLANNING_DAYS = 14;

const isDayList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((d) => typeof d === "string" && isDay(d));

const fail = (reason: ActivityRefusal) => ({ ok: false, reason }) as const;

const succeededOf = (items: readonly HistoryMission[]) => items.filter((m) => m.succeeded).length;

/** The mock of the history and the planning (LIV-11). Fixtures are relative to the clock; the unavailable days are kept per driver. */
export function createMockActivityPort(auth: Pick<DriverAuthPort, "currentSession">): ActivityPort {
  const today = () => tunisDay(now());

  /** The signed-in driver's fixture (a driver with none has nothing), or why there is no answer. */
  function mine(): ActivityResult<{ id: string; fixture: DriverActivityFixture | undefined }> {
    const id = auth.currentSession()?.driverId;
    if (id === undefined) return fail("sessionEnded");
    if (readItem(OFFLINE_KEY) === "1") return fail("offline");
    return { ok: true, value: { id, fixture: ACTIVITY_FIXTURES[id] } };
  }

  /** The months of the history: from the account's first month to the current one. */
  function range(fixture: DriverActivityFixture | undefined) {
    const lastMonth = today().slice(0, 7);
    const firstMonth = fixture?.firstMonth(today()) ?? lastMonth;
    return { firstMonth, lastMonth };
  }

  function planningOf(id: string, fixture: DriverActivityFixture | undefined): Planning {
    const start = today();
    const chosen = new Set(readTable(UNAVAILABLE_KEY, isDayList).get(id) ?? []);
    const days = Array.from({ length: PLANNING_DAYS }, (_, index): PlanningDay => {
      const day = addDays(start, index);
      const shifts = fixture?.shifts ?? {};
      const shift = shifts[weekday(day)] ?? null;
      const unavailable = chosen.has(day);
      return {
        day,
        state: fixture?.leaveOffsets.includes(index)
          ? "leave"
          : unavailable
            ? "unavailable"
            : shift !== null
              ? "working"
              : Object.keys(shifts).length > 0
                ? "off"
                : "unplanned",
        shift,
        unavailable,
        rounds: index === 0 ? (fixture?.roundsToday(day) ?? []) : [],
      };
    });
    return { days };
  }

  return {
    async history(month) {
      const who = mine();
      if (!who.ok) return who;
      const { fixture } = who.value;
      const { firstMonth, lastMonth } = range(fixture);
      const asked = month ?? lastMonth;
      if (!isMonth(asked) || !monthsBetween(firstMonth, lastMonth).includes(asked))
        return fail("outOfRange");
      const all = fixture?.missions(today()) ?? [];
      const inMonth = all.filter((m) => m.day.startsWith(asked));
      const monday = addDays(today(), 1 - weekday(today()));
      const week = all.filter((m) => m.day >= monday && m.day <= today());
      const timed = inMonth.filter((m) => m.kind === "delivery" && m.succeeded);
      const rating = fixture?.ratings(asked === lastMonth);
      return {
        ok: true,
        value: {
          month: asked,
          firstMonth,
          lastMonth,
          week:
            asked === lastMonth
              ? { from: monday, to: today(), missions: week.length, succeeded: succeededOf(week) }
              : null,
          missions: inMonth.length,
          succeeded: succeededOf(inMonth),
          deliveriesTimed: timed.length,
          deliveriesOnTime: timed.filter((m) => !m.late).length,
          ratings: rating?.ratings ?? 0,
          starsTotal: rating?.starsTotal ?? 0,
          days: [...new Set(inMonth.map((m) => m.day))]
            .sort()
            .reverse()
            .map((day) => {
              const items = inMonth.filter((m) => m.day === day);
              return { day, missions: items.length, succeeded: succeededOf(items) };
            }),
        },
      };
    },

    async historyDay(day) {
      const who = mine();
      if (!who.ok) return who;
      const { fixture } = who.value;
      const { firstMonth, lastMonth } = range(fixture);
      if (!isDay(day) || !monthsBetween(firstMonth, lastMonth).includes(day.slice(0, 7)))
        return fail("outOfRange");
      const items = (fixture?.missions(today()) ?? [])
        .filter((m) => m.day === day)
        .sort((a, b) => b.doneAt.localeCompare(a.doneAt))
        .map(({ day: _day, late: _late, ...mission }): HistoryMission => mission);
      return { ok: true, value: { day, items } };
    },

    async planning() {
      const who = mine();
      if (!who.ok) return who;
      return { ok: true, value: planningOf(who.value.id, who.value.fixture) };
    },

    async vehicle() {
      const who = mine();
      if (!who.ok) return who;
      return { ok: true, value: (VEHICLE_FIXTURES[who.value.id] ?? NO_VEHICLE)(today()) };
    },

    async setUnavailableDays(days) {
      const who = mine();
      if (!who.ok) return who;
      const { id, fixture } = who.value;
      const allowed = new Set(planningOf(id, fixture).days.map((d) => d.day));
      if (days.some((d) => !allowed.has(d))) return fail("outOfRange");
      const table = readTable(UNAVAILABLE_KEY, isDayList);
      table.set(id, [...new Set(days)].sort());
      if (!writeTable(UNAVAILABLE_KEY, table)) return fail("unavailable");
      return { ok: true, value: planningOf(id, fixture) };
    },
  };
}
