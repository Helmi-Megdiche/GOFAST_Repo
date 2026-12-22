// A29: a full report with fake names: every state, the 3 offers, 6 zones (one with no zone) and 14 customers. 120 orders.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const zone = (
  n: number,
  name: string | null,
  name_ar: string | null,
  name_en: string | null,
  pickup_orders: number,
  delivery_orders: number,
) => ({
  zone_id: name === null ? null : uuid(100 + n),
  name,
  name_ar,
  name_en,
  pickup_orders,
  delivery_orders,
});

const CUSTOMERS: [string | null, "company" | "person", number][] = [
  ["Boutique Yasmine", "company", 31],
  ["Parfumerie du Lac", "company", 19],
  ["Librairie El Amal", "company", 14],
  ["=1+1", "person", 11],
  ["Ben Salah, Amira", "person", 9],
  [null, "person", 7],
  ["Atelier Nour", "company", 6],
  ["Sami Trabelsi", "person", 5],
  ["Pharmacie Carthage", "company", 4],
  ["Ines Gharbi", "person", 3],
  ["Maison Zitouna", "company", 3],
  ["Walid Haddad", "person", 2],
  ["Fleurs de Sidi Bou", "company", 2],
  ["Rim Jaziri", "person", 1],
];

export function report(from: string, to: string, over: Record<string, unknown> = {}) {
  const states = [4, 9, 8, 2, 6, 17, 61, 3, 5, 1, 4];
  const names = [
    "received",
    "confirmed",
    "assigned",
    "pickup_failed",
    "picked_up",
    "in_transit",
    "delivered",
    "partially_delivered",
    "returned",
    "lost",
    "canceled",
  ];
  return {
    from,
    to,
    generated_at: "2026-12-22T09:30:00Z",
    total: 120,
    by_status: names.map((status, i) => ({ status, orders: states[i] })),
    by_service: [
      { service: "express", orders: 34 },
      { service: "standard", orders: 71 },
      { service: "scheduled", orders: 15 },
    ],
    by_zone: [
      zone(1, "Tunis Centre", "وسط تونس", "Central Tunis", 58, 31),
      zone(2, "La Marsa", "المرسى", "La Marsa", 27, 36),
      zone(3, "Ariana", "أريانة", "Ariana", 19, 22),
      zone(4, "Ben Arous", "بن عروس", "Ben Arous", 11, 18),
      zone(5, "Manouba", "منوبة", "Manouba", 5, 0),
      zone(6, null, null, null, 0, 13),
    ],
    by_customer: CUSTOMERS.map(([name, kind, orders], i) => ({
      customer_id: uuid(i + 1),
      kind,
      name,
      orders,
    })),
    other_customers: { customers: 2, orders: 3 },
    ...over,
  };
}

export const emptyReport = (from: string, to: string) =>
  report(from, to, {
    total: 0,
    by_status: report(from, to).by_status.map((s) => ({ ...s, orders: 0 })),
    by_service: report(from, to).by_service.map((s) => ({ ...s, orders: 0 })),
    by_zone: [],
    by_customer: [],
    other_customers: { customers: 0, orders: 0 },
  });
