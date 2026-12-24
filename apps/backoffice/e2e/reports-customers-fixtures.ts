// A29: a customers report with fake names: 14 customers, one with no name, one whose name looks like a formula, one with a long name, and
// 2 more customers after them.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// [name, kind, orders, canceled, returned, revenue in millimes]
const CUSTOMERS: [string | null, "company" | "person", number, number, number, number][] = [
  ["Boutique Yasmine", "company", 1250, 12, 31, 15_480_500],
  ["Société Tunisienne de Distribution de Parfums et Cosmétiques", "company", 310, 4, 9, 4_102_000],
  ["Librairie El Amal", "company", 140, 0, 2, 1_218_250],
  ["=1+1", "person", 11, 1, 0, 99_999],
  ["Ben Salah, Amira", "person", 9, 0, 1, 72_000],
  [null, "person", 7, 7, 0, 0],
  ["Atelier Nour", "company", 6, 0, 0, 48_500],
  ["Sami Trabelsi", "person", 5, 0, 5, 40_999],
  ["Pharmacie Carthage", "company", 4, 0, 0, 36_000],
  ["Ines Gharbi", "person", 3, 0, 0, 999],
  ["Maison Zitouna", "company", 3, 0, 0, 27_000],
  ["Walid Haddad", "person", 2, 0, 0, 18_000],
  ["Fleurs de Sidi Bou", "company", 2, 0, 0, 18_000],
  ["Rim Jaziri", "person", 1, 0, 0, 9_000],
];
const OTHERS = { customers: 2, orders: 2, canceled: 0, returned: 1, revenue_millimes: 16_000 };

const sum = (i: 2 | 3 | 4 | 5) => CUSTOMERS.reduce((total, c) => total + c[i], 0);

/** `money` false is the answer of a role without DR02. */
export function customersReport(from: string, to: string, money = true) {
  const amount = (millimes: number) => (money ? millimes : null);
  return {
    from,
    to,
    generated_at: "2026-12-22T09:30:00Z",
    total: {
      customers: CUSTOMERS.length + OTHERS.customers,
      orders: sum(2) + OTHERS.orders,
      canceled: sum(3) + OTHERS.canceled,
      returned: sum(4) + OTHERS.returned,
      revenue_millimes: amount(sum(5) + OTHERS.revenue_millimes),
    },
    by_customer: CUSTOMERS.map(([name, kind, orders, canceled, returned, revenue], i) => ({
      customer_id: uuid(i + 1),
      kind,
      name,
      orders,
      canceled,
      returned,
      revenue_millimes: amount(revenue),
    })),
    other_customers: { ...OTHERS, revenue_millimes: amount(OTHERS.revenue_millimes) },
  };
}

export function emptyCustomersReport(from: string, to: string) {
  const none = { customers: 0, orders: 0, canceled: 0, returned: 0, revenue_millimes: 0 };
  return { ...customersReport(from, to), total: none, by_customer: [], other_customers: none };
}
