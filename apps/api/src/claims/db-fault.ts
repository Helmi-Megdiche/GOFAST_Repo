/**
 * A 42501 that Postgres raised itself (a missing grant, an RLS fault), not a definer's refusal (whose message starts with "forbidden").
 * The claims files let it through, so the error filter answers 500 and logs (GH-239) instead of 403.
 */
export function isDbFault(error: unknown): boolean {
  // The driver's error sits in `cause` (Drizzle wraps it).
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { code, message, cause } = e as { code?: unknown; message?: unknown; cause?: unknown };
    if (code === "42501") return !(typeof message === "string" && message.startsWith("forbidden"));
    e = cause;
  }
  return false;
}
