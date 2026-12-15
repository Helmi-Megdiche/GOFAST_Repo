import { REFUSAL_REASON_MAX_LENGTH, REFUSAL_REASON_MIN_LENGTH } from "./constants";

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
