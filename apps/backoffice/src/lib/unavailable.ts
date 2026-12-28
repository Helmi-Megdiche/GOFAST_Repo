// T59: what a 503 of a file step says. The API names the cause in `fields`; a 503 that names none (a lost Redis, a proxy) says nothing about
// the scan. Every one can be tried again and keeps what a retry keeps.

export const UNAVAILABLE_REFUSALS = [
  "scanDown",
  "storeDown",
  "storageFull",
  "serviceDown",
] as const;
export type UnavailableRefusal = (typeof UNAVAILABLE_REFUSALS)[number];

const OF_REASON = new Map<string, UnavailableRefusal>([
  ["scanUnavailable", "scanDown"],
  ["storeUnavailable", "storeDown"],
  ["storageFull", "storageFull"],
]);

/**
 * R202: does this refusal end the attempt, so that the next send takes a new Idempotency-Key? `busy` and a 503 (the API's or a proxy's) say
 * nothing about an earlier send, which may have written: the retry keeps its key.
 */
export const endsAttempt = (refusal: string): boolean =>
  refusal !== "busy" && !UNAVAILABLE_REFUSALS.some((u) => u === refusal);

export function unavailableRefusalOf(body: unknown): UnavailableRefusal {
  const fields = (body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error
    ?.fields;
  const named = (fields ?? []).find((f) => OF_REASON.has(f.reason ?? ""));
  return OF_REASON.get(named?.reason ?? "") ?? "serviceDown";
}
