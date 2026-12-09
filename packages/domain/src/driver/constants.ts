/**
 * Driver app sign-in values (LIV-01, GH-49 D0). The cahier says "connexion par appareil reconnu et code PIN" and gives no
 * number: every value here is unsourced and goes to GOFAST as a question. Do not copy these numbers anywhere else (RV-07).
 */

const MINUTE = 60_000;

/** Unsourced, ask GOFAST (mockup AL01 shows 4 boxes, aria-label "Code PIN à 4 chiffres"): digits of the driver's PIN. */
export const DRIVER_PIN_LENGTH = 4;

/** Unsourced, ask GOFAST (proposal, like CODE_MAX_ATTEMPTS): wrong PINs in a row before the sign-in is locked. */
export const DRIVER_PIN_MAX_ATTEMPTS = 5;

/** Unsourced, ask GOFAST (proposal, like CODE_LOCK_MS): how long the sign-in stays locked after the last wrong PIN. */
export const DRIVER_PIN_LOCK_MS = 15 * MINUTE;
