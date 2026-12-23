/**
 * LIV-02, R305. Provisional, team 16 Dec, not in the cahier: the values below are a team choice until GOFAST answers.
 * The 100-point cap per request is the contract's technical cap (`PositionBatch`), not a business value.
 */
/** Keep one point at most every 30 s. */
export const KEEP_EVERY_MS = 30_000;
/** Send every 60 s (and right after the first point of a duty period). */
export const SEND_EVERY_MS = 60_000;
/** At most 100 points per request (contract). */
export const BATCH_MAX = 100;
/** Memory buffer: 240 points (2 h at one point per 30 s), the oldest dropped first. Never stored. */
export const BUFFER_MAX = 240;
/** IP05: the app was hidden at least 300 s (G-40 presence window, R302). */
export const LOST_AFTER_MS = 300_000;
/** The Android service asks the phone for a fix this often. PROVISIONAL, not in the cahier; the sender still keeps one per 30 s. */
export const ANDROID_INTERVAL_MS = 15_000;
