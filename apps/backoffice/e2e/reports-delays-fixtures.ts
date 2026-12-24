// A29: a delays report: the 3 offers (one with no order) and 5 delivery zones, one with no zone recorded.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const counts = (on_time: number, late: number, awaited: number) => ({
  orders: on_time + late + awaited,
  on_time,
  late,
  awaited,
});

const zone = (
  n: number,
  name: string | null,
  name_ar: string | null,
  name_en: string | null,
  figures: ReturnType<typeof counts>,
) => ({ zone_id: name === null ? null : uuid(100 + n), name, name_ar, name_en, ...figures });

export const delaysReport = (from: string, to: string) => ({
  from,
  to,
  generated_at: "2026-12-22T09:30:00Z",
  total: counts(1180, 96, 24),
  by_service: [
    { service: "express", ...counts(410, 58, 7) },
    { service: "standard", ...counts(770, 38, 17) },
    { service: "scheduled", ...counts(0, 0, 0) },
  ],
  by_zone: [
    zone(1, "Tunis Centre", "وسط تونس", "Central Tunis", counts(600, 30, 8)),
    zone(2, "La Marsa", "المرسى", "La Marsa", counts(300, 40, 9)),
    zone(3, "Ariana", "أريانة", "Ariana", counts(200, 20, 4)),
    zone(4, "Ben Arous", "بن عروس", "Ben Arous", counts(79, 0, 0)),
    zone(5, null, null, null, counts(1, 6, 3)),
  ],
});

export const emptyDelaysReport = (from: string, to: string) => ({
  ...delaysReport(from, to),
  total: counts(0, 0, 0),
  by_service: (["express", "standard", "scheduled"] as const).map((service) => ({
    service,
    ...counts(0, 0, 0),
  })),
  by_zone: [],
});
