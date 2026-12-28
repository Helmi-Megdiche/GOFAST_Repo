"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatKg, formatPhone } from "@fastgo/domain";
import { Ltr } from "@fastgo/ui";
import {
  TEXT_LANGS,
  displayValue,
  type SettingPoint,
  type SettingRefusal,
  type SettingTexts,
  type TextLang,
} from "@/lib/settings";
import { Money } from "../format";
import { useStepWith } from "../use-step";

/** `useStep` with the refusals of the settings. */
export function useSettingStep<T>() {
  const t = useTranslations("backoffice.settings.errors");
  return useStepWith<T, SettingRefusal>((refusal) => t(refusal));
}

/**
 * The name of a setting, from the labels of the audit log. Their trailing unit, "(s)", is dropped here: the value beside it carries its own
 * ("2 min"). A setting this screen does not know yet shows its code.
 */
export function useSettingName() {
  const t = useTranslations("backoffice.audit.settings");
  return (setting: string): string =>
    t.has(setting as "cash_warn_percent")
      ? t(setting as "cash_warn_percent").replace(/ \([^)]*\)$/, "")
      : setting;
}

/** A value with its unit; null is a rule that is off, or no limit. `exact` keeps seconds as seconds, beside a field that takes seconds. */
export function SettingValueText({
  value,
  unit,
  exact = false,
}: {
  value: number | null;
  unit: string;
  exact?: boolean;
}) {
  const t = useTranslations("backoffice.settings");
  const locale = useLocale();
  const shown = displayValue(value, unit, exact);
  if (shown.kind === "off") return <span>{t("off")}</span>;
  if (shown.kind === "toSet") return <span>{t("toSet")}</span>;
  if (shown.kind === "noLimit") return <span>{t("noLimit")}</span>;
  if (shown.kind === "money") return <Money millimes={shown.millimes} />;
  if (shown.kind === "time") return <Ltr>{shown.hhmm}</Ltr>;
  if (shown.kind === "phone") return <Ltr>{formatPhone(shown.phone)}</Ltr>;
  if (shown.kind === "kilograms")
    return (
      <span>
        {t.rich("units.kilograms", { n: () => <Ltr>{formatKg(shown.grams, locale)}</Ltr> })}
      </span>
    );
  const n = () => <Ltr>{shown.n}</Ltr>;
  if (shown.kind === "days" || shown.kind === "months")
    return (
      <span>
        {t.rich(`units.${shown.kind}`, { count: shown.n, n: (chunks) => <Ltr>{chunks}</Ltr> })}
      </span>
    );
  return <span>{t.rich(`units.${shown.kind}`, { n })}</span>;
}

/** One language of a text, in its own language and direction; long words wrap. */
function TextIn({ texts, lang }: { texts: SettingTexts; lang: TextLang }) {
  return (
    <span
      lang={lang}
      dir={lang === "ar" ? "rtl" : "ltr"}
      className="block text-start font-normal whitespace-pre-line [overflow-wrap:anywhere]"
    >
      {texts[lang]}
    </span>
  );
}

/** The text in the language of the screen. `empty` says what no text means here. */
export function LocalText({ texts, empty }: { texts: SettingTexts | null; empty?: string }) {
  const t = useTranslations("backoffice.settings");
  const locale = useLocale() as TextLang;
  return texts ? <TextIn texts={texts} lang={locale} /> : <span>{empty ?? t("toSet")}</span>;
}

/** FE-12: the point of the head office, as a map copies it: latitude, longitude. */
export function PointText({ point }: { point: SettingPoint | null | undefined }) {
  if (!point) return null;
  return (
    <span data-testid="setting-point" className="block font-normal text-muted">
      <Ltr>{`${point.lat}, ${point.lng}`}</Ltr>
    </span>
  );
}

/** A setting written in words, not as a number: a text (FE-03), or an address with its point (FE-12). */
export const isWritten = (unit: string): boolean => unit === "texts" || unit === "place";

/** The three languages, each with its label: what a person reads before approving. */
export function AllTexts({
  texts,
  empty,
  address = false,
}: {
  texts: SettingTexts | null;
  empty?: string;
  /** The labels of an address, not of a list. */
  address?: boolean;
}) {
  const t = useTranslations("backoffice.settings");
  if (!texts) return <span>{empty ?? t("toSet")}</span>;
  return (
    <span className="flex min-w-0 flex-col gap-2">
      {TEXT_LANGS.map((lang) => (
        <span key={lang} data-lang={lang} className="block min-w-0">
          <span className="block text-2xs font-semibold text-muted">
            {t(address ? `request.place.${lang}` : `request.texts.${lang}`)}
          </span>
          <TextIn texts={texts} lang={lang} />
        </span>
      ))}
    </span>
  );
}
