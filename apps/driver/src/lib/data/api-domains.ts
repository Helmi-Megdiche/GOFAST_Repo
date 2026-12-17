/**
 * Which data domains of the driver app talk to the API (GH-49, A1). One adapter per domain; a domain is on the API only when it is
 * listed in VITE_FG_API_DOMAINS (a comma list). Empty or unset means everything stays on the mock (dev, tests and e2e).
 * `auth` is A1; `missions` (duty, the list, accept, refuse and the arrived event) is A2; `cash` (the driver's cash sessions and the mission cash entry, LIV-08, LIV-09) is A4. Same shape as apps/web/src/lib/api/domains.ts.
 */
export const API_DOMAINS = ["auth", "missions", "cash"] as const;
export type ApiDomain = (typeof API_DOMAINS)[number];

/** Parses the list. An unknown name throws: a typo must not silently leave a domain on the mock. */
export function apiDomains(raw: string | undefined): ApiDomain[] {
  const names = (raw ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const known: readonly string[] = API_DOMAINS;
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    throw new Error(`VITE_FG_API_DOMAINS: unknown domain ${unknown.join(", ")}`);
  }
  return [...new Set(names)] as ApiDomain[];
}

/** `raw` defaults to the build-time flag (Vite inlines `import.meta.env.VITE_*`). */
export function usesApi(
  domain: ApiDomain,
  raw: string | undefined = import.meta.env.VITE_FG_API_DOMAINS,
): boolean {
  return apiDomains(raw).includes(domain);
}
