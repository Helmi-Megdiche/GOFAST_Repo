// A29: a drivers report with fake names: 14 drivers, one with no name, one whose name looks like a formula. That one without a name and
// Hatem Louati have no page.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// [name, missions, succeeded, deliveries, timed, on time, claimed, ratings, stars]. The last one was rated in the period without a mission.
const DRIVERS: [string | null, number, number, number, number, number, number, number, number][] = [
  ["Karim Mejri", 1250, 1247, 640, 600, 571, 4, 410, 1981],
  ["Sonia Ben Amor", 212, 198, 101, 96, 90, 2, 120, 566],
  ["Hatem Louati", 187, 180, 90, 88, 88, 0, 60, 251],
  ["=1+1", 150, 141, 77, 70, 61, 3, 41, 188],
  [null, 98, 90, 45, 40, 33, 1, 30, 120],
  ["Mohamed Ali Chaabane", 87, 85, 40, 39, 35, 0, 22, 110],
  ["Olfa Dridi", 64, 60, 30, 28, 28, 0, 14, 63],
  ["Youssef Ayari", 51, 40, 22, 18, 9, 2, 9, 31],
  ["Nizar Hamdi", 33, 33, 15, 0, 0, 0, 0, 0],
  ["Salma Kefi", 20, 18, 9, 9, 8, 0, 3, 14],
  ["Anis Ferchichi", 12, 12, 6, 6, 6, 0, 2, 10],
  ["Meriem Sassi", 5, 0, 2, 0, 0, 1, 1, 2],
  ["Bilel Nasri", 1, 1, 0, 0, 0, 0, 1, 5],
  ["Wassim Gharbi", 0, 0, 0, 0, 0, 0, 2, 9],
];

const counts = (
  missions: number,
  succeeded: number,
  deliveries: number,
  deliveries_timed: number,
  deliveries_on_time: number,
  deliveries_claimed: number,
  ratings: number,
  stars_total: number,
) => ({
  missions,
  succeeded,
  deliveries,
  deliveries_timed,
  deliveries_on_time,
  deliveries_claimed,
  ratings,
  stars_total,
});

const sum = (i: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8) => DRIVERS.reduce((total, d) => total + d[i], 0);

export const driversReport = (from: string, to: string) => ({
  from,
  to,
  generated_at: "2026-12-22T09:30:00Z",
  total: counts(sum(1), sum(2), sum(3), sum(4), sum(5), sum(6), sum(7), sum(8)),
  by_driver: DRIVERS.map(([name, ...figures], i) => ({
    driver_id: uuid(i + 1),
    name,
    has_page: name !== null && name !== "Hatem Louati",
    ...counts(...figures),
  })),
});

export const emptyDriversReport = (from: string, to: string) => ({
  ...driversReport(from, to),
  total: counts(0, 0, 0, 0, 0, 0, 0, 0),
  by_driver: [],
});
