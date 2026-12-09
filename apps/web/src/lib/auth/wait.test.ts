import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import ar from "@fastgo/i18n/messages/ar.json";
import en from "@fastgo/i18n/messages/en.json";
import fr from "@fastgo/i18n/messages/fr.json";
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
  it("is said in en and ar too", () => {
    expect(tr("en", en)(896_000)).toBe("Too many attempts. Try again in 15 min.");
    expect(tr("ar", ar)(896_000)).toContain("15");
    expect(tr("ar", ar)(896_000)).not.toContain("896");
  });
});
