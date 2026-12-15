import { safeNext, DEFAULT_AFTER_SIGN_IN } from "@fastgo/domain";
import { withLocale } from "./locale";
import type { Locale } from "@fastgo/i18n";

/** Where a person goes after signing in when the target is missing or refused. */
function home(locale: Locale): string {
  return `/${locale}/missions`;
}

/**
 * Where a visit without a session goes: the sign-in screen, with the target kept in ?next= (the path without the
 * locale and without the host, so it can only name a screen of this app).
 */
export function signInRedirect(locale: Locale, pathname: string, search: string): string {
  const target = withLocale(pathname, locale).slice(`/${locale}`.length) || "/";
  return `/${locale}/connexion?next=${encodeURIComponent(`${target}${search}`)}`;
}

/**
 * The screen to open after sign-in, in the current language. Only a path of this site is followed (`safeNext` of the shared
 * domain package refuses hosts, schemes, backslashes and the sign-in pages). The driver app has no /compte screen, so the
 * web default that `safeNext` falls back to is read as "refused" here.
 */
export function nextAfterSignIn(search: string, locale: Locale): string {
  const raw = new URLSearchParams(search).get("next");
  const path = safeNext(raw);
  if (path === DEFAULT_AFTER_SIGN_IN || path === "/") return home(locale);
  return `/${locale}${path}`;
}
