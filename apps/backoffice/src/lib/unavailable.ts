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

/** `busy`, a 503 (the API's or a proxy's) and a 403 (given before the key is looked up) say nothing about an earlier send, which may have written. */
const PROVES_NOTHING: readonly string[] = ["busy", "forbidden", ...UNAVAILABLE_REFUSALS];

/** R202: does this refusal end the attempt? Then the next send takes a new Idempotency-Key; else the retry keeps its key. */
export const endsAttempt = (refusal: string): boolean => !PROVES_NOTHING.includes(refusal);

/** R202: may an earlier send have written, after this answer? `before` is what was known until now. While it may, other content would be a second write. */
export const unsureAfter = (before: boolean, answer: string): boolean =>
  answer === "unavailable" || (UNAVAILABLE_REFUSALS as readonly string[]).includes(answer)
    ? true
    : before && !endsAttempt(answer);

export function unavailableRefusalOf(body: unknown): UnavailableRefusal {
  const fields = (body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error
    ?.fields;
  const named = (fields ?? []).find((f) => OF_REASON.has(f.reason ?? ""));
  return OF_REASON.get(named?.reason ?? "") ?? "serviceDown";
}
