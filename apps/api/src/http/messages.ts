import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { ErrorCode } from "./errors.ts";

type Locale = "fr" | "ar" | "en";
const catalogs: Record<Locale, Record<ErrorCode, string>> = {
  fr: fr.apiErrors as Record<ErrorCode, string>,
  ar: ar.apiErrors as Record<ErrorCode, string>,
  en: en.apiErrors as Record<ErrorCode, string>,
};

/**
 * The supported language the caller prefers most in Accept-Language (highest `q`, the first on a tie); fr when missing or
 * unsupported (the code never changes). GH-212 (review N2): `en;q=0.1, ar` is ar.
 */
export function pickLocale(header: string | undefined): Locale {
  let best: { tag: Locale; q: number } | null = null;
  for (const part of (header ?? "").split(",")) {
    const [range, ...params] = part.split(";");
    const tag = range?.trim().toLowerCase().split("-")[0];
    if (tag !== "fr" && tag !== "ar" && tag !== "en") continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (!Number.isFinite(q) || q <= 0 || q > 1) continue;
    if (best === null || q > best.q) best = { tag, q };
  }
  return best?.tag ?? "fr";
}

export const errorMessage = (code: ErrorCode, header: string | undefined): string =>
  catalogs[pickLocale(header)][code];
