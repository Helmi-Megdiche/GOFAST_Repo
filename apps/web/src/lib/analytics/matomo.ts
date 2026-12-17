import { readConsent, writeConsent } from "./consent";
import { analyticsPath, orderStepSlug, scrubReferrer } from "./path";

/**
 * FE-09: Matomo, self-hosted, same origin (/stats/matomo.js and /stats/matomo.php, routed by Caddy),
 * so the CSP needs no new origin. NEXT_PUBLIC_ANALYTICS=matomo turns it on at build time; any other
 * value leaves no banner, no link and no script. Nothing here runs before the visitor accepts:
 * `push` is the one way to talk to Matomo and it does nothing without a valid consent.
 */
export const ANALYTICS_ON = process.env.NEXT_PUBLIC_ANALYTICS === "matomo";
const SITE_ID = process.env.NEXT_PUBLIC_MATOMO_SITE_ID || "1";

declare global {
  interface Window {
    _paq?: unknown[][];
  }
}

let started = false;

/** Sets the Matomo queue and loads the script once. Only called after consent. */
function start(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const paq = (window._paq = window._paq ?? []);
  // Provisional (lead choice, FE-09): cookieless, so nothing is written on the visitor's device.
  paq.push(["disableCookies"]);
  paq.push(["setSiteId", SITE_ID]);
  paq.push(["setTrackerUrl", "/stats/matomo.php"]);
  const script = document.createElement("script");
  script.async = true;
  script.src = "/stats/matomo.js";
  document.head.appendChild(script);
}

/** The only door to Matomo: a no-op when the flag is off or the consent is missing, expired or withdrawn. */
export function push(command: unknown[]): void {
  if (!ANALYTICS_ON || readConsent() !== "accepted") return;
  start();
  window._paq?.push(command);
}

/** The commands `start` queues; they stay when a withdrawal empties the queue. */
const SETUP = new Set(["disableCookies", "setSiteId", "setTrackerUrl"]);

/**
 * Withdrawal. Later pushes are refused by `push`. Hits still waiting for matomo.js are dropped (once the
 * script has loaded, `_paq` is no longer an array and holds nothing). No `optUserOut`: in Matomo it
 * writes the `mtm_consent_removed` cookie even with `disableCookies`, and that cookie would block a later
 * acceptance after a reload (review of #331).
 */
export function stopMatomo(): void {
  const paq = typeof window === "undefined" ? undefined : window._paq;
  if (!Array.isArray(paq)) return;
  const kept = paq.filter((command) => SETUP.has(String(command[0])));
  paq.length = 0;
  paq.push(...kept);
}

export function setConsent(accepted: boolean): void {
  writeConsent(accepted);
  if (!accepted) stopMatomo();
}

let lastTracked: string | null = null;

/**
 * One page view for a measured page, plus the order funnel step on the order pages. The URL and the
 * title are the clean path (no query, no hash, no token); the referrer is cleaned too.
 */
export function trackPage(pathname: string): void {
  const path = analyticsPath(pathname);
  if (!path || path === lastTracked) return;
  lastTracked = path;
  const origin = window.location.origin;
  push(["setCustomUrl", `${origin}${path}`]);
  push(["setDocumentTitle", path]);
  push(["setReferrerUrl", scrubReferrer(document.referrer, origin)]);
  push(["trackPageView"]);
  const step = orderStepSlug(path);
  if (step) push(["trackEvent", "commande", "etape", step]);
}

/** Back to "nothing tracked yet": the page shown when the visitor accepts is counted. */
export function resetTracked(): void {
  lastTracked = null;
}

const CREATED_KEY = "fg.analytics.created";

/** Tab memory of the orders already counted: a reload or the back button does not count them again. */
function firstTime(code: string): boolean {
  try {
    const seen: unknown = JSON.parse(window.sessionStorage.getItem(CREATED_KEY) ?? "[]");
    const list = Array.isArray(seen) ? seen.filter((item) => typeof item === "string") : [];
    if (list.includes(code)) return false;
    window.sessionStorage.setItem(CREATED_KEY, JSON.stringify([...list, code].slice(-20)));
    return true;
  } catch {
    return true;
  }
}

/**
 * An order was created and its confirmation is shown: counted once per order in this tab. The code is
 * only the key of that tab memory; Matomo gets no amount, no code, no value, and the clean URL of the
 * page (never `location.href`, which carries `?n=`).
 */
export function trackOrderCreated(code: string): void {
  if (!ANALYTICS_ON || readConsent() !== "accepted" || !firstTime(code)) return;
  const path = analyticsPath(window.location.pathname);
  if (path) push(["setCustomUrl", `${window.location.origin}${path}`]);
  push(["trackEvent", "commande", "creee"]);
}
