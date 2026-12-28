import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import { waitText } from "./wait";

const tr = (locale: "fr" | "en" | "ar", messages: object) => {
  const t = createTranslator({ locale, messages, namespace: "auth.notices" } as never) as never as (
    key: string,
    values: object,
  ) => string;
  return (ms: number) => waitText(ms, t);
};

describe("N3: a wait is told in minutes from 60 seconds", () => {
  const fr_ = tr("fr", fr);
  it("keeps seconds under a minute", () => {
    expect(fr_(59_000)).toBe("Trop de tentatives. Réessayez dans 59 s.");
    expect(fr_(1)).toBe("Trop de tentatives. Réessayez dans 1 s.");
  });
  it("rounds minutes up from 60 s", () => {
    expect(fr_(60_000)).toBe("Trop de tentatives. Réessayez dans 1 min.");
    expect(fr_(61_000)).toBe("Trop de tentatives. Réessayez dans 2 min.");
    expect(fr_(895_200)).toBe("Trop de tentatives. Réessayez dans 15 min.");
  });
  it("#732: tells a wait of two hours or more in hours", () => {
    expect(fr_(2 * 3_600_000 - 1_000)).toBe("Trop de tentatives. Réessayez dans 120 min.");
    expect(fr_(2 * 3_600_000)).toBe("Trop de tentatives. Réessayez dans 2 h.");
    expect(fr_(24 * 3_600_000 - 5_000)).toBe("Trop de tentatives. Réessayez dans 24 h.");
    expect(tr("en", en)(3 * 3_600_000)).toBe("Too many attempts. Try again in 3 h.");
    expect(tr("ar", ar)(3 * 3_600_000)).toContain("3");
  });
  it("is said in en and ar too", () => {
    expect(tr("en", en)(896_000)).toBe("Too many attempts. Try again in 15 min.");
    expect(tr("ar", ar)(896_000)).toContain("15");
    expect(tr("ar", ar)(896_000)).not.toContain("896");
  });
});
