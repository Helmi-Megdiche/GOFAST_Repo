import type { components } from "@fastgo/contract";

// A30: fake figures of a month. Each total is the sum of its parts.

export type Indicators = components["schemas"]["Indicators"];

const previousMonth = (month: string) => {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number - 2, 1)).toISOString().slice(0, 7);
};

export function indicators(month: string, over: Partial<Indicators> = {}): Indicators {
  return {
    month,
    // 22 December 2026, 10 h 30 in Tunis.
    generated_at: "2026-12-22T09:30:00Z",
    volumes: { orders_created: 1284, orders_delivered: 1131 },
    revenue: {
      total_millimes: 48_620_500,
      order_invoices_millimes: 31_240_250,
      monthly_billing_millimes: 18_100_750,
      credit_notes_millimes: 720_500,
    },
    previous: {
      month: previousMonth(month),
      orders_created: 1200,
      orders_delivered: 1050,
      revenue_millimes: 42_650_000,
    },
    receivables: {
      total_millimes: 12_870_400,
      invoices: 23,
      overdue_millimes: 3_420_150,
      overdue_invoices: 7,
    },
    cod: {
      to_pay_out_millimes: 27_455_300,
      to_prepare_millimes: 19_205_100,
      to_transfer_millimes: 8_250_200,
      with_drivers_millimes: 2_310_700,
    },
    ...over,
  };
}

export type Breakdown = components["schemas"]["IndicatorsBreakdown"];

const figures = (
  [orders_created, orders_delivered, revenue_millimes]: [number, number, number],
  [on_time, late, failed, awaited]: [number, number, number, number],
) => ({
  orders_created,
  orders_delivered,
  revenue_millimes,
  outcomes: { on_time, late, failed, awaited },
});

const zone = (
  n: number,
  [name, name_ar, name_en]: [string, string, string],
  of: ReturnType<typeof figures>,
) => ({ zone_id: `00000000-0000-4000-8000-00000000000${n}`, name, name_ar, name_en, ...of });

/** The month of `indicators` by zone and by offer: the lines add up to the total, the revenue with the unassigned credit notes. */
export function breakdown(month: string, over: Partial<Breakdown> = {}): Breakdown {
  return {
    month,
    generated_at: "2026-12-22T09:30:00Z",
    total: figures([1284, 1131, 48_620_500], [1020, 88, 61, 37]),
    unassigned_credit_notes_millimes: 120_500,
    by_zone: [
      zone(
        1,
        ["Tunis Centre", "وسط تونس", "Central Tunis"],
        figures([520, 468, 21_300_000], [430, 30, 22, 12]),
      ),
      zone(
        2,
        ["La Marsa", "المرسى", "La Marsa"],
        figures([340, 301, 14_250_500], [270, 25, 18, 10]),
      ),
      zone(3, ["Ariana", "أريانة", "Ariana"], figures([260, 231, 9_640_250], [205, 21, 12, 9])),
      zone(
        4,
        ["Ben Arous", "بن عروس", "Ben Arous"],
        figures([150, 131, 3_800_750], [115, 12, 9, 6]),
      ),
      {
        zone_id: null,
        name: null,
        name_ar: null,
        name_en: null,
        ...figures([14, 0, -250_500], [0, 0, 0, 0]),
      },
    ],
    by_service: [
      { service: "express", ...figures([610, 552, 27_900_000], [495, 48, 29, 19]) },
      { service: "standard", ...figures([590, 512, 17_541_000], [465, 33, 27, 15]) },
      { service: "scheduled", ...figures([84, 67, 3_300_000], [60, 7, 5, 3]) },
    ],
    ...over,
  };
}
