import { isAuthEntryPath, safeNext } from "@fastgo/domain";
import { locales } from "@fastgo/i18n/locales";
import { hasSessionCopy } from "../data/session";

// Placeholder origin: only used to read a path and its query.
const SELF = "https://fastgo.invalid";

/** The path without its locale prefix, and its query, as `safeNext` would keep them. */
function split(path: string): { pathname: string; next: string | null } | null {
  try {
    const url = new URL(path, SELF);
    const [, first, ...rest] = url.pathname.split("/");
    const pathname = (locales as readonly string[]).includes(first ?? "")
      ? `/${rest.join("/")}`
      : url.pathname;
    return { pathname, next: url.searchParams.get("next") };
  } catch {
    return null;
  }
}

/**
 * Sign-in URL after a 401. `?next=` only ever holds a path on this site (no open redirect), and
 * never a sign-in or sign-up page (S2): when the page is already leaving to sign-in (the account
 * guard got there first), the page the person came from is kept, not the sign-in URL.
 */
export function signInUrl(locale: string, currentPath: string): string {
  let target = currentPath;
  // A nested sign-in URL (`/connexion?next=/connexion?next=…`) unwraps one level at a time.
  for (let depth = 0; depth < 5; depth += 1) {
    const parts = split(target);
    if (!parts || !isAuthEntryPath(parts.pathname)) break;
    target = parts.next ?? "";
  }
  const next = safeNext(target);
  return `/${locale}/connexion?next=${encodeURIComponent(next)}`;
}

/**
 * A write answered 401: leave for sign-in exactly once. The client ends the stored session on a 401,
 * and the account guard then replaces the route itself (with the query kept), so the writer only
 * navigates when the stored session is still there (the guard has nothing to react to).
 * Only for what renders under `RequireSession`: elsewhere (W16, the order steps) nobody else would leave.
 */
export function leaveForSignInOnce(
  locale: string,
  currentPath: string,
  assign: (url: string) => void = (url) => window.location.assign(url),
  copyRemains: () => boolean = hasSessionCopy,
): boolean {
  // Copy gone: the guard is already redirecting (once). Copy kept: nothing else will, so go.
  if (!copyRemains()) return false;
  assign(signInUrl(locale, currentPath));
  return true;
}
