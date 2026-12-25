import type { Webhook } from "../webhooks";

/**
 * Fake webhooks of the validated fixture merchant (PRO-07, screen P08). Mock only. One whose last
 * send was received, one that failed, one never used. No secret is kept.
 */
export const FIXTURE_WEBHOOKS: (Webhook & { accountId: string })[] = [
  {
    id: "webhook-shop",
    accountId: "acc-merchant-validated",
    mode: "live",
    url: "https://boutique.example/gofast",
    events: ["order.status_changed", "order.weight_price_changed"],
    createdAt: "2026-10-12T09:05:00Z",
    lastDelivery: { at: "2026-11-03T16:20:00Z", ok: true, status: 200 },
  },
  {
    id: "webhook-stock",
    accountId: "acc-merchant-validated",
    mode: "live",
    url: "https://stock.boutique.example/api/notifications/gofast/commandes",
    events: ["order.status_changed", "order.weight_price_changed"],
    createdAt: "2026-10-11T08:00:00Z",
    lastDelivery: { at: "2026-11-02T11:45:00Z", ok: false, status: 500 },
  },
  {
    id: "webhook-trial",
    accountId: "acc-merchant-validated",
    mode: "test",
    url: "https://essai.boutique.example/gofast",
    events: ["order.status_changed", "order.weight_price_changed"],
    createdAt: "2026-10-10T10:30:00Z",
    lastDelivery: null,
  },
];
