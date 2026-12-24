/**
 * Fake API keys and test orders of the validated fixture merchant (PRO-07, screen P08). Mock only.
 * A key row never holds the key itself, only its last 4 characters.
 */
export const FIXTURE_API_KEYS = [
  {
    id: "key-shop",
    accountId: "acc-merchant-validated",
    createdBy: "acc-merchant-validated",
    name: "Boutique en ligne",
    mode: "live" as const,
    last4: "3f9a",
    createdAt: "2026-10-12T09:00:00Z",
    lastUsedAt: "2026-11-03T16:20:00Z",
    revokedAt: null,
  },
  {
    id: "key-trial",
    accountId: "acc-merchant-validated",
    createdBy: "acc-merchant-validated",
    name: "Essais du site",
    mode: "test" as const,
    last4: "b07c",
    createdAt: "2026-10-20T10:30:00Z",
    lastUsedAt: null,
    revokedAt: null,
  },
];

export const FIXTURE_TEST_ORDERS = [
  {
    id: "test-order-1",
    accountId: "acc-merchant-validated",
    trackingNumber: "TEST-9QK2M4XA",
    recipientName: "Amel Ben Salah",
    totalMillimes: 8000,
    createdAt: "2026-11-03T14:05:00Z",
  },
];
