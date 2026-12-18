/** FE-09: how long a cookie choice (accept or refuse) is kept before the banner asks again. */
const DAY = 24 * 60 * 60 * 1000;

/** Provisional, team value (lead's choice for FE-09, 17 Dec 2026): about 6 months. Not from the cahier. */
export const CONSENT_VALIDITY_MS = 183 * DAY;
