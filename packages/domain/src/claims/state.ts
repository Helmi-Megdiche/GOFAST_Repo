import { CLAIM_MESSAGE_MAX_CHARS } from "../order/constants";

const HOUR = 3_600_000;

/**
 * The claim categories of the mockups (C07). PROVISIONAL: GOFAST's list is still open (G-14, #17) and becomes admin-editable later, so
 * the contract types the field as a plain string and the API checks it against this list (400 `categoryInvalid`). Labels are in i18n.
 */
export const CLAIM_CATEGORIES = ["damage", "loss", "delay", "billing", "other"] as const;
export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];

/** Own-key test: `"toString"` or `"__proto__"` is not a category. */
export const isClaimCategory = (value: string): value is ClaimCategory =>
  (CLAIM_CATEGORIES as readonly string[]).includes(value);

/** What is stored (the mockup's names, H13): "Ouverte", "À compléter" (the client must answer), "Résolu". */
export type ClaimStatus = "open" | "toComplete" | "resolved";
/** What the client sees: the stored status, or "archived" (R804), which is derived, never stored. */
export type ClaimState = ClaimStatus | "archived";

type ClaimTimes = {
  status: ClaimStatus;
  closedAt: string | null;
  archivedAt?: string | null;
  /** The days this claim can be reopened, kept from its opening (setting `claim_reopen_days`). */
  reopenDays: number;
};

/** R804: until when a resolved claim can be reopened (epoch ms); null when it is not resolved or has no closing time. */
export function reopenableUntilMs(claim: ClaimTimes): number | null {
  if (claim.status !== "resolved" || !claim.closedAt) return null;
  return Date.parse(claim.closedAt) + claim.reopenDays * 24 * HOUR;
}

/**
 * R804 (GH-24, one rule for the web and the API): a resolved claim is archived from EXACTLY `closedAt + reopenDays`. A resolved claim with
 * no closing time cannot be reopened (RV-23: the database refuses that row; here it is archived rather than reopenable forever).
 */
export function claimStateOf(claim: ClaimTimes, atMs: number): ClaimState {
  if (claim.archivedAt) return "archived";
  if (claim.status !== "resolved") return claim.status;
  const until = reopenableUntilMs(claim);
  return until !== null && atMs < until ? "resolved" : "archived";
}

/** The client may write while the claim is open or waits for them; a resolved claim is reopened first, an archived one is read-only. */
export const canReply = (state: ClaimState): boolean => state === "open" || state === "toComplete";
/** R804: only a resolved claim inside its window. */
export const canReopen = (state: ClaimState): boolean => state === "resolved";

/** R804: when GOFAST's answer is due (epoch ms), from since when the customer waits and the claim's own answer time; null when nobody waits. */
export const claimAnswerDueMs = (
  waitingSinceMs: number | null,
  answerHours: number,
): number | null => (waitingSinceMs === null ? null : waitingSinceMs + answerHours * HOUR);

/**
 * RV-22 (GH-24 B4): what is wrong with a claim message, checked on the TRIMMED text, before any write. A NUL cannot be stored in PostgreSQL
 * text (22021, a 500 otherwise); blank after trimming is no message; the cap counts code points (CLAIM_MESSAGE_MAX_CHARS).
 */
export function claimMessageProblem(
  text: string,
  max: number = CLAIM_MESSAGE_MAX_CHARS,
): "invalid" | "minLength" | "maxLength" | null {
  if (text.includes("\u0000")) return "invalid";
  const trimmed = text.trim();
  if (trimmed === "") return "minLength";
  return [...trimmed].length > max ? "maxLength" : null;
}
