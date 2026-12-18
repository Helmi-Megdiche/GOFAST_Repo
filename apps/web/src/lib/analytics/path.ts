import { routing } from "@/i18n/routing";

/**
 * FE-09: which pages are measured, and under which path. A whitelist: a page that is not listed is
 * never measured, so a new private page is private by default. The result has no query, no hash and
 * no token: tracking codes (/suivi/<code>), recipient links (/d/<token>) and the account, merchant
 * and sign-in pages never reach Matomo.
 */
const SITE_PAGES = new Set([
  "services",
  "commercants",
  "zones",
  "aide",
  "contact",
  "livreur",
  "installer",
  "suivi",
]);

/** The order steps under /commander (the entry page has no step and is tracked as "entree"). */
const ORDER_STEPS = new Set([
  "expediteur",
  "destinataire",
  "colis",
  "service",
  "verification",
  "code",
  "confirmation",
  "hors-zone",
]);

const LEGAL_SLUG = /^[a-z-]+$/;

function parts(pathname: string): { locale: string; rest: string[] } | null {
  const clean = pathname.split(/[?#]/)[0] ?? "";
  const [locale, ...rest] = clean.split("/").filter(Boolean);
  if (!locale || !(routing.locales as readonly string[]).includes(locale)) return null;
  return { locale, rest };
}

/** The path to report for a page, or null when the page is not measured. Takes a pathname with its locale. */
export function analyticsPath(pathname: string): string | null {
  const p = parts(pathname);
  if (!p) return null;
  const { locale, rest } = p;
  const [first, second, ...more] = rest;
  const base = `/${locale}`;
  if (first === undefined) return base;
  // A tracking code after /suivi is cut off.
  if (first === "suivi") return `${base}/suivi`;
  if (more.length > 0) return null;
  if (first === "legal")
    return second && LEGAL_SLUG.test(second) ? `${base}/legal/${second}` : null;
  if (first === "commander") {
    if (second === undefined) return `${base}/commander`;
    return ORDER_STEPS.has(second) ? `${base}/commander/${second}` : null;
  }
  if (second === undefined && SITE_PAGES.has(first)) return `${base}/${first}`;
  return null;
}

/**
 * The step to report to the order funnel, or null for any other page. The confirmation page is not
 * a step: it reports the order itself ("creee"), and only when an order is really shown.
 */
export function orderStepSlug(pathname: string): string | null {
  const path = analyticsPath(pathname);
  const p = path && parts(path);
  if (!p || p.rest[0] !== "commander") return null;
  const step = p.rest[1];
  if (step === undefined) return "entree";
  return step === "confirmation" ? null : step;
}

/**
 * The referrer Matomo may keep: an external site reduced to its origin (its path may carry a token), or one of our measured
 * pages. A page of ours that is not measured, or anything that is not a URL, gives "".
 */
export function scrubReferrer(referrer: string, siteOrigin: string): string {
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  if (url.origin !== siteOrigin) return `${url.origin}/`;
  const path = analyticsPath(url.pathname);
  return path ? `${url.origin}${path}` : "";
}
