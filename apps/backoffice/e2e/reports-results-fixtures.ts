// A29: a results report: missions by zone (one with no zone) and by driver (12, one with no name, one with no page), orders by delivery zone.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** `failures` in the contract's order: absent, unreachable, refused, address, other, lost. */
type Failures = [number, number, number, number, number, number];
type Line = { succeeded: number; failures: Failures };

const missions = ({ succeeded, failures }: Line) => {
  const [recipient_absent, phone_unreachable, recipient_refused, address_incorrect, other, lost] =
    failures;
  const failed = failures.reduce((a, b) => a + b, 0);
  return {
    missions: succeeded + failed,
    succeeded,
    failed,
    recipient_absent,
    phone_unreachable,
    recipient_refused,
    address_incorrect,
    other,
    lost,
  };
};

const sum = (lines: Line[]): Line => ({
  succeeded: lines.reduce((n, l) => n + l.succeeded, 0),
  failures: [0, 1, 2, 3, 4, 5].map((i) =>
    lines.reduce((n, l) => n + l.failures[i]!, 0),
  ) as Failures,
});

// name, succeeded, failures.
const DRIVERS: [string | null, number, Failures][] = [
  ["Sami Ben Test", 410, [12, 8, 5, 4, 2, 1]],
  ["Nour El Houda Trabelsi-Exemple", 320, [10, 9, 3, 2, 1, 0]],
  ["Karim Essai", 210, [6, 4, 2, 1, 0, 0]],
  ["Amel Fictive", 150, [4, 3, 1, 1, 1, 0]],
  [null, 90, [3, 2, 0, 0, 0, 0]],
  ["Hedi Démo", 70, [2, 1, 1, 0, 0, 0]],
  ["Rania Test", 60, [1, 1, 0, 1, 0, 0]],
  ["Walid Exemple", 40, [1, 0, 0, 0, 0, 0]],
  ["Ines Essai", 30, [0, 1, 0, 0, 0, 0]],
  ["Fares Fictif", 20, [0, 0, 1, 0, 0, 0]],
  ["Mouna Démo", 10, [0, 0, 0, 0, 0, 0]],
  ["Aziz Test", 0, [1, 0, 0, 0, 0, 0]],
];

const driverLines = DRIVERS.map(([, succeeded, failures]) => ({ succeeded, failures }));
const total = sum(driverLines);

// Three zones take whole drivers; "no zone" takes the rest, so the lists sum to the total.
const zoneLines: [string | null, string | null, string | null, Line][] = [
  ["Tunis Centre", "وسط تونس", "Central Tunis", sum(driverLines.slice(0, 2))],
  ["La Marsa", "المرسى", "La Marsa", sum(driverLines.slice(2, 5))],
  ["Ariana", "أريانة", "Ariana", sum(driverLines.slice(5, 10))],
  [null, null, null, sum(driverLines.slice(10))],
];

const zoneId = (i: number, name: string | null) => (name === null ? null : uuid(100 + i));

const orderCounts = (delivered: number, failed: number, awaited: number) => ({
  orders: delivered + failed + awaited,
  delivered,
  failed,
  awaited,
});

const orderZones = [
  { name: "Tunis Centre", name_ar: "وسط تونس", name_en: "Central Tunis", c: [640, 21, 14] },
  { name: "La Marsa", name_ar: "المرسى", name_en: "La Marsa", c: [350, 18, 9] },
  { name: "Ben Arous", name_ar: "بن عروس", name_en: "Ben Arous", c: [180, 7, 3] },
  { name: null, name_ar: null, name_en: null, c: [0, 0, 5] },
] as const;

export const resultsReport = (from: string, to: string) => ({
  from,
  to,
  generated_at: "2026-12-22T09:30:00Z",
  missions: {
    total: missions(total),
    by_zone: zoneLines.map(([name, name_ar, name_en, line], i) => ({
      zone_id: zoneId(i, name),
      name,
      name_ar,
      name_en,
      ...missions(line),
    })),
    by_driver: DRIVERS.map(([name], i) => ({
      driver_id: uuid(i + 1),
      name,
      has_page: i !== 2,
      ...missions(driverLines[i]!),
    })),
  },
  orders: {
    total: orderCounts(1170, 46, 31),
    by_zone: orderZones.map(({ c, ...z }, i) => ({
      zone_id: zoneId(i, z.name),
      ...z,
      ...orderCounts(c[0], c[1], c[2]),
    })),
  },
});

const NO_MISSIONS = {
  total: missions({ succeeded: 0, failures: [0, 0, 0, 0, 0, 0] }),
  by_zone: [],
  by_driver: [],
};
const NO_ORDERS = { total: orderCounts(0, 0, 0), by_zone: [] };

export const emptyResultsReport = (from: string, to: string) => ({
  ...resultsReport(from, to),
  missions: NO_MISSIONS,
  orders: NO_ORDERS,
});
export const ordersOnlyReport = (from: string, to: string) => ({
  ...resultsReport(from, to),
  missions: NO_MISSIONS,
});
export const missionsOnlyReport = (from: string, to: string) => ({
  ...resultsReport(from, to),
  orders: NO_ORDERS,
});
