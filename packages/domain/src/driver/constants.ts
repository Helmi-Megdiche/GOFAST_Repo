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

/**
 * GH-205 DA3 (supervisor on #205, 14 Dec: PROVISIONAL technical caps, no new GOFAST value; G-33 stays open). What the API accepts as a
 * refusal reason, in code points after trimming: at least 1 (the contract refuses an empty one), at most the cap that a claim message
 * also takes (the same technical limit, a free text). They are the API's: the phone's own `REFUSAL_REASON_*` above are its form's.
 * The database says the same numbers (`core.missions.refusal_reason`, 0033): a test compares them.
 */
export const MISSION_REFUSAL_REASON_MIN_CODE_POINTS = 1;
export const MISSION_REFUSAL_REASON_MAX_CODE_POINTS = 2000;

/**
 * GH-205 DA3 (supervisor on #205, 14 Dec: PROVISIONAL technical cap): how far after the server's reception time an `occurred_at` may be
 * (a phone clock that runs ahead). Same value as the clock skew that the Google sign-in allows on a token's `iat` (`MAX_SKEW_S` = 300 s,
 * #212). An `occurred_at` long before the reception is valid (an event kept offline, LIV-10). The database says the same number
 * (`core.mission_arrived`, 0033): a test compares them.
 */
export const MISSION_EVENT_MAX_SKEW_MS = 5 * MINUTE;

/**
 * GH-230 P1c slice 2 (PROVISIONAL technical cap, no GOFAST value: the cahier says "commentaire obligatoire" for `other` and gives no
 * length, the contract says "a server setting (unsourced)"): the failure note of a `pickupFailed` or `deliveryFailed`, in code points
 * after trimming. The same cap as a refusal reason. The database says the same numbers (`core.mission_failures`, 0037): a test compares.
 */
export const MISSION_FAILURE_NOTE_MIN_CODE_POINTS = 1;
export const MISSION_FAILURE_NOTE_MAX_CODE_POINTS = 2000;

/**
 * Driver app offline delivery-code check (LIV-06, R402, GH-230).
 */

/** Source: design of 15 Dec, `OfflineCheck` in packages/contract (alg `pbkdf2-sha256-t8`): the only fingerprint width allowed. */
export const OFFLINE_FINGERPRINT_BITS = 8;

/**
 * PROVISIONAL technical guard, not a business value and not from the cahier or GOFAST: the most PBKDF2 iterations the phone accepts
 * from the server, so a bad value cannot freeze the app. The contract `iterations` has no `maximum` yet (noted in the PR).
 */
export const MAX_ITERATIONS = 10_000_000;
