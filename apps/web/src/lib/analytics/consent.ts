import { CONSENT_VALIDITY_MS } from "@fastgo/domain";
import { readJson, writeJson } from "@/lib/storage";

/**
 * FE-09: the visitor's cookie choice, kept on this device through lib/storage.ts. The value is
 * { analytics: boolean, at: ISO UTC }. Missing, broken, unreadable or older than CONSENT_VALIDITY_MS
 * all mean "none": the banner asks again and nothing is measured.
 */
export const CONSENT_KEY = "fg.consent.v1";

export type ConsentState = "accepted" | "refused" | "none";

export function readConsent(now: number = Date.now()): ConsentState {
  const value = readJson(CONSENT_KEY);
  if (typeof value !== "object" || value === null) return "none";
  const { analytics, at } = value as { analytics?: unknown; at?: unknown };
  if (typeof analytics !== "boolean" || typeof at !== "string") return "none";
  const time = Date.parse(at);
  if (Number.isNaN(time) || now - time > CONSENT_VALIDITY_MS) return "none";
  return analytics ? "accepted" : "refused";
}

const listeners = new Set<() => void>();
let reopened = false;

function emit() {
  for (const listener of [...listeners]) listener();
}

export function writeConsent(analytics: boolean, now: number = Date.now()): void {
  writeJson(CONSENT_KEY, { analytics, at: new Date(now).toISOString() });
  reopened = false;
  emit();
}

/** The footer link "Gérer les cookies": shows the banner again, whatever was chosen. */
export function reopenBanner(): void {
  reopened = true;
  emit();
}

export function isBannerReopened(): boolean {
  return reopened;
}

/** For useSyncExternalStore: this tab's changes and, through "storage", another tab's. */
export function subscribeConsent(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}
