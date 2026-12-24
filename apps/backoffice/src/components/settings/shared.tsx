"use client";

import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import { displayValue, type SettingRefusal } from "@/lib/settings";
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

/** A value with its unit; null is a rule that is off. `exact` keeps seconds as seconds, beside a field that takes seconds. */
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
  const shown = displayValue(value, unit, exact);
  if (shown.kind === "off") return <span>{t("off")}</span>;
  if (shown.kind === "toSet") return <span>{t("toSet")}</span>;
  if (shown.kind === "money") return <Money millimes={shown.millimes} />;
  const n = () => <Ltr>{shown.n}</Ltr>;
  if (shown.kind === "days" || shown.kind === "months")
    return (
      <span>
        {t.rich(`units.${shown.kind}`, { count: shown.n, n: (chunks) => <Ltr>{chunks}</Ltr> })}
      </span>
    );
  return <span>{t.rich(`units.${shown.kind}`, { n })}</span>;
}
