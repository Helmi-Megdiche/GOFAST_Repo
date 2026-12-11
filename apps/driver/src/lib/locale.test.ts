import { beforeEach, describe, expect, it } from "vitest";
import { defaultLocale, locales } from "@fastgo/i18n";
import {
  LOCALE_STORAGE_KEY,
  localeFromPathname,
  readStoredLocale,
  withLocale,
  writeStoredLocale,
} from "./locale";

beforeEach(() => localStorage.clear());

describe("locale resolution (GH-49 D0: / goes to the last chosen language or fr)", () => {
  it("uses the documented storage key", () => {
    expect(LOCALE_STORAGE_KEY).toBe("fg.driver.locale");
  });

  it("falls back to fr when nothing is stored", () => {
    expect(readStoredLocale()).toBe("fr");
    expect(defaultLocale).toBe("fr");
  });

  it.each(locales.map((l) => [l]))("returns the stored locale %s", (locale) => {
    writeStoredLocale(locale);
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe(locale);
    expect(readStoredLocale()).toBe(locale);
  });

  it.each([["de"], [""], ["AR"], ["{}"], ["constructor"]])(
    "ignores the stored value %j that is not a locale",
    (value) => {
      localStorage.setItem(LOCALE_STORAGE_KEY, value);
      expect(readStoredLocale()).toBe("fr");
    },
  );

  it("never throws when storage is blocked", () => {
    const real = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    try {
      expect(readStoredLocale()).toBe("fr");
      expect(() => writeStoredLocale("ar")).not.toThrow();
    } finally {
      if (real) Object.defineProperty(window, "localStorage", real);
    }
  });
});

describe("localeFromPathname", () => {
  it.each(locales.map((l) => [l]))("reads %s from the first segment", (locale) => {
    expect(localeFromPathname(`/${locale}`)).toBe(locale);
    expect(localeFromPathname(`/${locale}/profil`)).toBe(locale);
  });

  it.each([["/"], ["/de/profil"], ["/profil/fr"], ["/fra"], ["/AR"]])("gives null for %s", (p) => {
    expect(localeFromPathname(p)).toBeNull();
  });
});

describe("withLocale", () => {
  it.each(locales.map((l) => [l]))(
    "swaps the locale segment for %s and keeps the rest",
    (locale) => {
      expect(withLocale("/fr/profil/langue", locale)).toBe(`/${locale}/profil/langue`);
      expect(withLocale("/ar", locale)).toBe(`/${locale}`);
    },
  );

  it("prefixes a path that has no locale", () => {
    expect(withLocale("/profil", "en")).toBe("/en/profil");
    expect(withLocale("/", "ar")).toBe("/ar");
  });
});
