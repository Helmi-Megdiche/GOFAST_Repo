/**
 * Every order and sign-in value in one place. Only the 15-minute price guarantee comes from the
 * cahier (CMD-04, R205). Everything marked "unsourced" comes from the mockup or is a proposal: it is
 * listed in the PR for GOFAST to confirm. Values marked "Provisional" come from GOFAST's answers of
 * 6 Nov 2026 (docs/spec/reponses-gofast.md). Do not copy these numbers anywhere else.
 */

import { ATTACHMENT_TYPES } from "../attachments";
import { MAX_ATTACHMENT_BYTES } from "../limits";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** R205: the price is valid for 15 minutes, then recalculated and validated again. Sourced. */
export const QUOTE_VALIDITY_MS = 15 * MINUTE;

/** Unsourced (proposal): a draft is kept 24 h after its last edit, then deleted on read. */
export const DRAFT_RETENTION_MS = 24 * HOUR;

/** Helmi, 7 Dec, #143 (not in the cahier): how long an expired session's draft waits for its owner. */
export const DRAFT_LOCK_MS = 30 * MINUTE;

/**
 * Provisional: GOFAST answers, 6 Nov 2026 (docs/spec/reponses-gofast.md).
 * R406: the recipient link stops working 24 h after the order is final.
 */
export const RECIPIENT_LINK_AFTER_DELIVERY_MS = 24 * HOUR;

/** Unsourced (mockup W20): the SMS code has 6 digits. */
export const CODE_LENGTH = 6;

/** Unsourced (mockup W20 "valable 5 minutes"). */
export const CODE_VALIDITY_MS = 5 * MINUTE;

/** Unsourced (the mockup shows a 42 s countdown with no source): a new code after 60 s. */
export const CODE_RESEND_DELAY_MS = 60 * 1000;

/** Unsourced (proposal, R102 "limited attempts"): 5 wrong codes, then locked for 15 minutes. */
export const CODE_MAX_ATTEMPTS = 5;
export const CODE_LOCK_MS = 15 * MINUTE;

/**
 * Unsourced (proposal, PR #5 review): a verified code still counts for its step (create the account
 * or the order, set a new password) for 10 minutes after it was typed, then it must be sent again.
 */
export const CODE_VERIFIED_WINDOW_MS = 10 * MINUTE;

/**
 * Unsourced (proposal, PR #5 review): a Google sign-in left half-way (W22, the e-mail or SMS code) is
 * forgotten 30 minutes after the account was chosen in the Google chooser.
 */
export const GOOGLE_PENDING_MAX_AGE_MS = 30 * MINUTE;

/** Unsourced (proposal): at most 5 codes sent to one phone or e-mail in the same 15 minutes. */
export const CODE_MAX_SENDS = 5;
export const CODE_SEND_WINDOW_MS = 15 * MINUTE;

/** Unsourced (mockup W19 "10 caractères au minimum"). */
export const PASSWORD_MIN_LENGTH = 10;

/**
 * Digits of a parcel's handover code.
 * Provisional: GOFAST answers, 6 Nov 2026 (docs/spec/reponses-gofast.md).
 */
export const DELIVERY_CODE_DIGITS = 4;

/**
 * Declared value above which a stronger proof would apply. GOFAST has not fixed it: null means the
 * rule never triggers (see proof.ts). Do not put a number here without the cahier.
 */
export const PROOF_VALUE_THRESHOLD_MILLIMES: number | null = null;

/**
 * Fee when the client cancels once the driver has arrived (CMD-08, R212, D7). Millimes.
 * Provisional: GOFAST answers, 6 Nov 2026 (docs/spec/reponses-gofast.md).
 */
export const CANCEL_FEE_MILLIMES = 5000;

/**
 * Travel fee of a pickup made impossible by the customer (R505, T43), millimes: the back-office decides if it is charged. Provisional:
 * GOFAST answers, 6 Nov 2026 (docs/spec/reponses-gofast.md, R505: 5 DT).
 */
export const FAILED_PICKUP_FEE_MILLIMES = 5000;

/** Fee of a new delivery attempt (R504, D7), millimes. Provisional: GOFAST answers, 6 Nov 2026: free. */
export const NEW_ATTEMPT_FEE_MILLIMES = 0;

/** Fee of the return to the sender after a failure (R504, R607, D7), millimes. Provisional: GOFAST answers, 6 Nov 2026. */
export const RETURN_FEE_MILLIMES = 5000;

/**
 * Weight gap tolerated between the declared and the measured weight (R208), in grams. Provisional:
 * GOFAST answers, 6 Nov 2026: 500 g while the declared weight is up to 5 kg, 10 % of it above.
 */
export const WEIGHT_TOLERANCE_FLAT_G = 500;
export const WEIGHT_TOLERANCE_FLAT_UP_TO_G = 5000;
export const WEIGHT_TOLERANCE_PERCENT = 10;

/** R801: a damage or a loss is reported within 48 h of the delivery or of the finding. Provisional: GOFAST answers, 6 Nov 2026 (docs/spec/reponses-gofast.md). */
export const CLAIM_REPORT_DELAY_HOURS = 48;

/** R801: the longest reason staff write to open a damage or loss claim after the delay, in code points. A technical cap; the DB CHECK (0128) and the contract repeat it. */
export const CLAIM_LATE_REASON_MAX_CHARS = 500;

/**
 * R802: without a declared value, the compensation cap is 100 DT, in millimes. Provisional: GOFAST
 * answers, 6 Nov 2026. Shown on C07 only: no refund is ever computed in the client space.
 */
export const CLAIM_FLAT_CAP_MILLIMES = 100_000;

/** R804: a closed claim can be reopened for 30 days, then it is archived. Provisional: GOFAST answers, 6 Nov 2026. */
export const CLAIM_REOPEN_WINDOW_MS = 30 * 24 * HOUR;

/**
 * GH-24: the longest claim message, in Unicode code points (as JSON Schema's `maxLength` and PostgreSQL's `char_length` count;
 * not the JavaScript `length`, which counts an emoji twice). Unsourced: a technical cap, not a business value (RV-07, supervisor 7589640587). Contract `maxLength`, service 400 and a
 * DB CHECK (0031) use it.
 */
export const CLAIM_MESSAGE_MAX_CHARS = 2000;

/**
 * GH-27 (FE-06): the longest name on the contact form, in code points. Unsourced: a technical cap, not a business value (RV-07).
 * Contract `maxLength`, service 400 and a DB CHECK (0032) use it.
 */
export const CONTACT_NAME_MAX_CHARS = 100;

/**
 * GH-27 (FE-06): the longest e-mail address on the contact form. Source: RFC 5321 (a path is at most 256 octets with its angle
 * brackets, so an address is at most 254), not a business value. Contract `maxLength` and a DB CHECK (0032) use it.
 */
export const CONTACT_EMAIL_MAX_CHARS = 254;

/** R804: GOFAST answers a claim within 48 h (text of C07). Provisional: GOFAST answers, 6 Nov 2026. */
export const CLAIM_REPLY_DELAY_HOURS = 48;

/** BO-12: an answer due within this is "due soon" in the staff queue. PROVISIONAL: the cahier is silent. */
export const CLAIM_DUE_SOON_HOURS = 4;

/** BO-12: the longest title of a reply template, in code points. A technical cap; the DB CHECK (0088) and the contract repeat it. */
export const CLAIM_TEMPLATE_TITLE_MAX_CHARS = 80;

/**
 * Claim attachments (H12): the file rule is shared (`packages/domain/src/attachments.ts`, size `MAX_ATTACHMENT_BYTES`),
 * at most 5 files. Provisional: GOFAST answers, 6 Nov 2026.
 */
export const CLAIM_ATTACHMENT_MAX_BYTES = MAX_ATTACHMENT_BYTES;
export const CLAIM_ATTACHMENT_MAX_FILES = 5;
/** An uploaded file not sent within this time is erased. PROVISIONAL: lead, 23 Dec 2026; migration 0110 repeats it. */
export const CLAIM_UPLOAD_KEEP_HOURS = 24;
/** The most unsent uploads one account may hold. PROVISIONAL: lead, 23 Dec 2026; migration 0110 repeats it. */
export const CLAIM_UPLOADS_UNSENT_MAX = 20;
export const CLAIM_ATTACHMENT_TYPES = ATTACHMENT_TYPES;

/**
 * R501 (docs/spec/reponses-gofast.md:47, GOFAST 6 Nov 2026, PROVISIONAL, admin-editable): two delivery attempts, then the parcel goes back to
 * the sender. A retry is refused once the parcel has failed this many times.
 */
export const DELIVERY_ATTEMPTS_MAX = 2;

/**
 * R503 (docs/spec/reponses-gofast.md:48, PROVISIONAL): hours the recipient has to answer after a failed delivery before the return starts.
 * The clock that starts the return is the worker's, not the staff routes'.
 */
export const RETURN_ANSWER_HOURS = 24;

/**
 * GH-187: the B2B cash ceiling (R304), in millimes. Provisional: GOFAST answers, 6 Nov 2026 (docs/spec/reponses-gofast.md
 * line 10): B2B 1 000 DT, COD included. The value in force is the admin setting `core.pricing_settings.cash_ceiling_b2b_millimes`
 * (migration 0023, team decision #189); this constant is only its documented default, and a test checks that the two agree.
 * Refusing an order whose cash is above it is our addition (no driver could take it), not the cahier's. The B2C ceiling
 * (500 DT) has its own constant below (`CASH_CEILING_B2C_MILLIMES`, FIN-06).
 */
export const CASH_CEILING_B2B_MILLIMES = 1_000_000;

/**
 * Sourced: GOFAST answers, 6 Nov 2026, D8 (docs/spec/reponses-gofast.md l.10): a driver holds at most 500 DT of
 * private-customer (B2C) cash. The value is sourced. R304 refuses a mission that would go above it
 * "unless Logistique agrees": that exception is PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; open question 3 of #234).
 */
export const CASH_CEILING_B2C_MILLIMES = 500_000;

/** PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; admin-editable later): R701 warns when held cash reaches 80 % of a ceiling. */
export const CASH_WARN_PERCENT = 80;

/**
 * PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; admin-editable later): R304, D8: the handover is late from 18:00 Africa/Tunis on the
 * day after the oldest unremitted collection.
 */
export const CASH_HANDOVER_CUTOFF_HOUR_TUNIS = 18;

/** PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; admin-editable later): R304, D8: the handover is due this many Tunis days after the oldest unremitted collection. */
export const CASH_HANDOVER_DAY_OFFSET = 1;

/** PROVISIONAL (CMD-11, the cahier is silent): the order of a recurring day is made this long before its pickup starts. */
export const RECURRING_LEAD_MS = 24 * 3_600_000;
/** PROVISIONAL (CMD-11): the most live recurring orders one customer or company has. */
export const RECURRING_MAX = 20;
