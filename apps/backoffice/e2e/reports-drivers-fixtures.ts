// A29: a drivers report with fake names: 13 drivers, one with no name, one whose name looks like a formula. That one without a name and
// Hatem Louati have no page.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// [name, missions, succeeded, deliveries, timed, on time, claimed]
const DRIVERS: [string | null, number, number, number, number, number, number][] = [
  ["Karim Mejri", 1250, 1247, 640, 600, 571, 4],
  ["Sonia Ben Amor", 212, 198, 101, 96, 90, 2],
  ["Hatem Louati", 187, 180, 90, 88, 88, 0],
  ["=1+1", 150, 141, 77, 70, 61, 3],
  [null, 98, 90, 45, 40, 33, 1],
  ["Mohamed Ali Chaabane", 87, 85, 40, 39, 35, 0],
  ["Olfa Dridi", 64, 60, 30, 28, 28, 0],
  ["Youssef Ayari", 51, 40, 22, 18, 9, 2],
  ["Nizar Hamdi", 33, 33, 15, 0, 0, 0],
  ["Salma Kefi", 20, 18, 9, 9, 8, 0],
  ["Anis Ferchichi", 12, 12, 6, 6, 6, 0],
  ["Meriem Sassi", 5, 0, 2, 0, 0, 1],
  ["Bilel Nasri", 1, 1, 0, 0, 0, 0],
];

const counts = (
  missions: number,
  succeeded: number,
  deliveries: number,
  deliveries_timed: number,
  deliveries_on_time: number,
  deliveries_claimed: number,
) => ({
  missions,
  succeeded,
  deliveries,
  deliveries_timed,
  deliveries_on_time,
  deliveries_claimed,
});

const sum = (i: 1 | 2 | 3 | 4 | 5 | 6) => DRIVERS.reduce((total, d) => total + d[i], 0);

export const driversReport = (from: string, to: string) => ({
  from,
  to,
  generated_at: "2026-12-22T09:30:00Z",
  total: counts(sum(1), sum(2), sum(3), sum(4), sum(5), sum(6)),
  by_driver: DRIVERS.map(([name, ...figures], i) => ({
    driver_id: uuid(i + 1),
    name,
    has_page: name !== null && name !== "Hatem Louati",
    ...counts(...figures),
  })),
});

export const emptyDriversReport = (from: string, to: string) => ({
  ...driversReport(from, to),
  total: counts(0, 0, 0, 0, 0, 0),
  by_driver: [],
});
