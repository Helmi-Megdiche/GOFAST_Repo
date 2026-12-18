/** How often the app asks the port again (mock: every 5 s), besides on focus and when another tab changes the storage. */
export const POLL_MS = 5000;
/**
 * LIVE3: while the live channel is up the app hears every change of its missions at once, so the poll is only a safety net (provisional,
 * team choice: the cahier gives no value).
 */
export const LIVE_POLL_MS = 30_000;
