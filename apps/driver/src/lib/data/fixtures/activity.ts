import { addDays } from "../../calendar";
import type {
  HistoryMission,
  OwnPaper,
  OwnVehicle,
  PaperKind,
  PlanningDay,
  PlanningZone,
} from "../ports";
import { AMINE_ID, SAMI_ID } from "./driver-ids";

/**
 * Fake history and planning of the mock (LIV-11), all relative to today. Only Sami has any: Amine has nothing (empty states, planning
 * `unplanned`). No name, phone, street or amount.
 */
export type FixtureDone = HistoryMission & { day: string; late: boolean };

export type DriverActivityFixture = {
  firstMonth(today: string): string;
  missions(today: string): FixtureDone[];
  ratings(currentMonth: boolean): { ratings: number; starsTotal: number };
  /** By weekday, 1 for Monday. */
  shifts: Partial<Record<number, NonNullable<PlanningDay["shift"]>>>;
  /** Days of approved leave, counted from today. */
  leaveOffsets: number[];
  roundsToday(today: string): PlanningDay["rounds"];
};

const CENTRE: PlanningZone = {
  id: "zone-centre",
  name: "Centre",
  nameAr: "الوسط",
  nameEn: "Centre",
};
const LAC: PlanningZone = { id: "zone-lac", name: "Lac", nameAr: "البحيرة", nameEn: "Lake" };

const shift = (startTime: string, endTime: string, zones: PlanningZone[]) => ({
  startTime,
  endTime,
  zones,
});

/** The month before `today`, `YYYY-MM`. */
const previousMonth = (today: string) => addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7);

/** `count` missions on `day`; the ones listed in `failed` failed, the ones in `late` were handed over after the promised time. */
function dayOf(day: string, count: number, failed: number[] = [], late: number[] = []) {
  return Array.from({ length: count }, (_, i): FixtureDone => {
    const number = `${day.slice(5, 7)}${day.slice(8, 10)}${String(i).padStart(2, "0")}`;
    return {
      day,
      missionId: `done-${day}-${i}`,
      trackingCode: `FG-${number.slice(0, 4)}-${number.slice(4)}AB`,
      kind: i % 3 === 0 ? "pickup" : "delivery",
      zone: i % 4 === 3 ? LAC : CENTRE,
      // 09:00 Tunis and then every half hour.
      doneAt: new Date(Date.parse(`${day}T08:00:00Z`) + i * 1_800_000).toISOString(),
      succeeded: !failed.includes(i),
      late: late.includes(i),
    };
  });
}

const sami: DriverActivityFixture = {
  firstMonth: previousMonth,
  missions: (today) => {
    const last = previousMonth(today);
    const rows = [
      ...dayOf(today, 9, [], [4]),
      ...dayOf(addDays(today, -1), 11, [2]),
      ...dayOf(addDays(today, -3), 8),
    ];
    const taken = new Set(rows.map((r) => r.day));
    for (const [date, count, failed] of [
      ["22", 7, [1, 5]],
      ["15", 10, []],
      ["08", 6, [0]],
    ] as const) {
      const day = `${last}-${date}`;
      if (!taken.has(day)) rows.push(...dayOf(day, count, [...failed], [2]));
    }
    return rows;
  },
  ratings: (current) => (current ? { ratings: 5, starsTotal: 24 } : { ratings: 3, starsTotal: 14 }),
  shifts: {
    1: shift("09:00", "17:00", [CENTRE, LAC]),
    2: shift("09:00", "17:00", [CENTRE]),
    3: shift("09:00", "17:00", [CENTRE]),
    4: shift("13:00", "21:00", [LAC]),
    5: shift("09:00", "17:00", [CENTRE]),
  },
  leaveOffsets: [9],
  roundsToday: (today) => [
    { id: "round-centre", name: "Centre", startAt: `${today}T08:00:00.000Z`, stopCount: 8 },
  ],
};

export const ACTIVITY_FIXTURES: Partial<Record<string, DriverActivityFixture>> = {
  [SAMI_ID]: sami,
};

/** ZC8: a paper whose last valid day is `daysLeft` days from today; null is a paper with no date (R302 blocks all but the licence). */
function paper(today: string, name: PaperKind, daysLeft: number | null): OwnPaper {
  const expired = daysLeft !== null && daysLeft < 0;
  return {
    paper: name,
    state: daysLeft === null ? "missing" : expired ? "expired" : "ok",
    until: daysLeft === null ? null : addDays(today, daysLeft),
    daysLeft,
    toRenew: daysLeft !== null && daysLeft <= 30,
    blocksMissions: name !== "licence" && (daysLeft === null || expired),
  };
}

const vehicleWith =
  (vehicle: OwnVehicle["vehicle"], ...days: [number | null, number | null, number | null]) =>
  (today: string): OwnVehicle => ({
    vehicle,
    papers: [
      paper(today, "licence", days[0]),
      paper(today, "insurance", days[1]),
      paper(today, "inspection", days[2]),
    ],
  });

/** Sami is the mockup (AL20); Amine has an ended insurance and no inspection date. */
export const VEHICLE_FIXTURES: Partial<Record<string, (today: string) => OwnVehicle>> = {
  [SAMI_ID]: vehicleWith({ kind: "moto", plate: "123 TU 4567" }, 800, 150, 28),
  [AMINE_ID]: vehicleWith({ kind: "voiture", plate: "456 TU 7890" }, 400, -3, null),
};

/** Any other driver: nothing recorded. */
export const NO_VEHICLE = vehicleWith(null, null, null, null);
