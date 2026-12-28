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

export function unavailableRefusalOf(body: unknown): UnavailableRefusal {
  const fields = (body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error
    ?.fields;
  const named = (fields ?? []).find((f) => OF_REASON.has(f.reason ?? ""));
  return OF_REASON.get(named?.reason ?? "") ?? "serviceDown";
}
