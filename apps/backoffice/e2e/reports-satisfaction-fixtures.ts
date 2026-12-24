// A29: a satisfaction report with fake names: 3 weeks, 12 drivers, one with no name and one who left (no page).

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// [name, ratings, stars]
const DRIVERS: [string | null, number, number][] = [
  ["Karim Mejri", 410, 1981],
  ["Sonia Ben Amor", 120, 566],
  ["Hatem Louati", 60, 251],
  ["=1+1", 41, 188],
  [null, 30, 120],
  ["Mohamed Ali Chaabane", 22, 110],
  ["Olfa Dridi", 14, 63],
  ["Youssef Ayari", 9, 31],
  ["Nizar Hamdi", 5, 25],
  ["Salma Kefi", 3, 14],
  ["Anis Ferchichi", 2, 10],
  ["Meriem Sassi", 1, 2],
];
const RATINGS = DRIVERS.reduce((total, d) => total + d[1], 0);
const STARS = DRIVERS.reduce((total, d) => total + d[2], 0);

const week = (from: string, to: string, ratings: number, stars_total: number, claims: number) => ({
  from,
  to,
  ratings,
  stars_total,
  claims,
});

export function satisfactionReport(from: string, to: string) {
  return {
    from,
    to,
    generated_at: "2026-12-22T09:30:00Z",
    total: {
      ratings: RATINGS,
      stars_total: STARS,
      by_customers: RATINGS - 200,
      by_recipients: 200,
      claims: 23,
    },
    by_stars: [529, 161, 20, 5, 2].map((ratings, i) => ({ stars: 5 - i, ratings })),
    by_tag: [
      { tag: "fast", ratings: 340 },
      { tag: "courteous", ratings: 290 },
      { tag: "careful", ratings: 111 },
      { tag: "late", ratings: 12 },
    ],
    by_category: [
      { category: "damage", claims: 7 },
      { category: "loss", claims: 2 },
      { category: "delay", claims: 9 },
      { category: "billing", claims: 0 },
      { category: "other", claims: 5 },
    ],
    period_unit: "week",
    by_period: [
      week("2026-12-01", "2026-12-06", 400, 1900, 8),
      week("2026-12-07", "2026-12-13", 317, STARS - 1900, 15),
      week("2026-12-14", "2026-12-15", 0, 0, 0),
    ],
    by_driver: DRIVERS.map(([name, ratings, stars_total], i) => ({
      driver_id: uuid(i + 1),
      name,
      has_page: name !== null && name !== "Hatem Louati",
      ratings,
      stars_total,
    })),
  };
}

export function emptySatisfactionReport(from: string, to: string) {
  const full = satisfactionReport(from, to);
  return {
    ...full,
    total: { ratings: 0, stars_total: 0, by_customers: 0, by_recipients: 0, claims: 0 },
    by_stars: full.by_stars.map((s) => ({ ...s, ratings: 0 })),
    by_tag: full.by_tag.map((s) => ({ ...s, ratings: 0 })),
    by_category: full.by_category.map((s) => ({ ...s, claims: 0 })),
    by_period: full.by_period.map((p) => ({ ...p, ratings: 0, stars_total: 0, claims: 0 })),
    by_driver: [],
  };
}
