/**
 * The tracking code that always answers "found": a fixture order `in_transit` with an estimated
 * time of 2026-11-04T13:20:00Z, built in fixtures/orders.ts. Fake data.
 */
export const FOUND_TRACKING_CODE = "FG-7K4M-2QXP";

/** The recipient link of that order (SUI-02), fixed so a test can open it: 22 base64url characters. Fake, mock only. */
export const FIXTURE_RECIPIENT_TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";

/**
 * SUI-03 scenarios of the mock, one link each (fake tokens, 22 base64url characters). The failure times are set when the fixtures
 * are seeded, always 2 h before: FG-5A1Z-0012 has two parcels `delivery_failed` after one attempt.
 * - FAILED: a failure with an open offer. CHOSEN: the same, with a window already picked.
 * - ENDED: FG-5A1D-0008, delivered, its link still alive (PATCH answers 409 `orderEnded`).
 */
export const FIXTURE_FAILED_TOKEN = "Fx7kM2qPzR9tLw3NvB8cF1";
export const FIXTURE_CHOSEN_TOKEN = "Fx7kM2qPzR9tLw3NvB8cC2";
export const FIXTURE_ENDED_TOKEN = "Fx7kM2qPzR9tLw3NvB8cE3";
/** LIV-08: a delivered order whose recipient paid the COD in cash (FG-5C3A-0001). */
export const FIXTURE_PAID_TOKEN = "Fx7kM2qPzR9tLw3NvB8cP4";
