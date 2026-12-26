/** Proof level of a parcel (ADR-1, section 4 table), weakest to strongest. */
export const PROOF_LEVELS = [
  "codeOrPhotoWithPosition",
  "codeOrSignatureAndPhoto",
  "codeOrAgentPhoneWithSignatureAndPhoto",
] as const;
export type ProofLevel = (typeof PROOF_LEVELS)[number];

/**
 * Proof of delivery shown on W15 (rules from the cahier):
 * - ordinary parcel, no COD: recipient code, or photo with position
 * - fragile parcel: code, or signature and photo
 * - COD: code; failing that, an agent validates by phone, with signature and photo
 * - declared value above the threshold: as COD
 * COD wins over fragile (it is the stricter rule).
 */
export type ProofRule = "codeOrPhotoPosition" | "codeOrSignaturePhoto" | "codeElseAgentPhone";

export type ProofResult = { rule: ProofRule };

/**
 * `threshold`: the order's own declared-value threshold (an admin setting, stamped on the quote and the order), null for none.
 * Strictly above it, as the cahier says.
 */
export function proofFor(
  parcel: { fragile: boolean; cod: boolean; declaredValueMillimes: number | null },
  threshold: number | null,
): ProofResult {
  const above =
    threshold != null &&
    parcel.declaredValueMillimes != null &&
    parcel.declaredValueMillimes > threshold;
  const rule: ProofRule =
    parcel.cod || above
      ? "codeElseAgentPhone"
      : parcel.fragile
        ? "codeOrSignaturePhoto"
        : "codeOrPhotoPosition";
  return { rule };
}

/** Proof level of a parcel (ADR-1): the strongest rule that applies wins. */
export function proofLevelFor(
  parcel: { fragile: boolean; codMillimes: number | null },
  order: { totalDeclaredValueMillimes: number | null; strongerProofRequested: boolean },
  threshold: number | null,
): ProofLevel {
  if (handoverCodeRequired(parcel, order, threshold))
    return "codeOrAgentPhoneWithSignatureAndPhoto";
  if (parcel.fragile || order.strongerProofRequested) return "codeOrSignatureAndPhoto";
  return "codeOrPhotoWithPosition";
}

/** A handover code is required when the parcel has COD, or the order total is above (strictly) the threshold. */
export function handoverCodeRequired(
  parcel: { fragile: boolean; codMillimes: number | null },
  order: { totalDeclaredValueMillimes: number | null; strongerProofRequested: boolean },
  threshold: number | null,
): boolean {
  if (parcel.codMillimes != null) return true;
  return (
    threshold != null &&
    order.totalDeclaredValueMillimes != null &&
    order.totalDeclaredValueMillimes > threshold
  );
}
