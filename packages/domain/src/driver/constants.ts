/**
 * Driver app sign-in values (LIV-01, GH-49 D0). The cahier says "connexion par appareil reconnu et code PIN" and gives no
 * number. Team decision #189 (Helmi, 10 Dec 2026: no contact with GOFAST, the team sets these values and can change them): the
 * values below stand. Do not copy these numbers anywhere else (RV-07).
 */

const MINUTE = 60_000;

/** Team decision #189 (mockup AL01 shows 4 boxes, aria-label "Code PIN à 4 chiffres"): digits of the driver's PIN. */
export const DRIVER_PIN_LENGTH = 4;

/** Team decision #189 (like CODE_MAX_ATTEMPTS): wrong PINs in a row before the sign-in is locked. */
export const DRIVER_PIN_MAX_ATTEMPTS = 5;

/** Team decision #189 (like CODE_LOCK_MS): how long the sign-in stays locked after the last wrong PIN. */
export const DRIVER_PIN_LOCK_MS = 15 * MINUTE;

/**
 * Driver app missions (LIV-03, GH-49 D1). The cahier gives the alert and the "délai d'acceptation" but no number.
 * Every value below is unsourced and goes to GOFAST as a question. Do not copy these numbers anywhere else (RV-07).
 */

/**
 * Unsourced, ask GOFAST: seconds the driver has to accept an offered mission. 120 is the countdown of the AL05 mockup
 * (the bar and the "1:42" box). The server sets `expires_at = offered_at + this`; the phone only shows `expires_at`.
 */
export const MISSION_ACCEPT_DELAY_S = 120;

/**
 * Unsourced, ask GOFAST: shortest reason (in characters, after trimming) that makes a refusal valid. The cahier says
 * "refus motivé" but gives no list of reasons (open question): the reason is free text.
 */
export const REFUSAL_REASON_MIN_LENGTH = 3;

/** Unsourced, ask GOFAST: longest refusal reason, in characters. */
export const REFUSAL_REASON_MAX_LENGTH = 200;
