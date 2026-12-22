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
