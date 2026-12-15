import { FAILURE_REASONS, type FailureReason } from "../order/order-model";
import {
  MISSION_FAILURE_NOTE_MAX_CODE_POINTS,
  REFUSAL_REASON_MAX_LENGTH,
  REFUSAL_REASON_MIN_LENGTH,
} from "./constants";

/**
 * "Refus motivé" (LIV-03): the reason is free text (the cahier gives no list, open question). Returns the trimmed reason,
 * or null when it is shorter than REFUSAL_REASON_MIN_LENGTH or longer than REFUSAL_REASON_MAX_LENGTH characters.
 * Characters are counted by code point, so an emoji or a letter outside the BMP counts once.
 */
export function cleanRefusalReason(input: string): string | null {
  const reason = input.trim();
  const length = Array.from(reason).length;
  if (length < REFUSAL_REASON_MIN_LENGTH || length > REFUSAL_REASON_MAX_LENGTH) return null;
  return reason;
}

export type FailureReasonVerdict =
  | { ok: true; reasonCode: FailureReason; note: string | null }
  | { refused: "reasonCode" | "required" | "invalid" | "maxLength" };

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * R502, "autre (commentaire obligatoire)": the reason of a failed pickup or delivery. `reasonCode` is one of FAILURE_REASONS (GOFAST's
 * answers of 6 Nov 2026), else `reasonCode`. The note is trimmed; `other` needs one that is not blank (`required`); a NUL or a lone
 * surrogate is `invalid` (the database would refuse it); more than MISSION_FAILURE_NOTE_MAX_CODE_POINTS is `maxLength`. A blank note on
 * another reason is no note (null). Checked in this order: reasonCode, invalid, required, maxLength.
 */
export function cleanFailureReason(
  reasonCode: string,
  note: string | null | undefined,
): FailureReasonVerdict {
  if (!(FAILURE_REASONS as readonly string[]).includes(reasonCode))
    return { refused: "reasonCode" };
  const text = (note ?? "").trim();
  if (LONE_SURROGATE_RE.test(text) || text.includes("\u0000")) return { refused: "invalid" };
  if (text === "") {
    return reasonCode === "other"
      ? { refused: "required" }
      : { ok: true, reasonCode: reasonCode as FailureReason, note: null };
  }
  if (Array.from(text).length > MISSION_FAILURE_NOTE_MAX_CODE_POINTS)
    return { refused: "maxLength" };
  return { ok: true, reasonCode: reasonCode as FailureReason, note: text };
}
