"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatDateParts, formatMillimes, type Locale } from "@fastgo/i18n";
import { formatKg, formatPhone, isBackofficeRole } from "@fastgo/domain";
import { Ltr } from "@fastgo/ui";
import {
  ACTION_KEYS,
  ENTITY_KEYS,
  keyOfCode,
  type AuditEvent,
  type Entry,
  type Value,
} from "@/lib/audit";
import { dateOnlyToInstant } from "@/lib/dates";
import { DateOnly, DateTime, Money, Name } from "../format";

/**
 * The words of the log in the current language, as plain strings (selects, CSV). A code the catalog does not know is shown as it is.
 */
export function useAuditText() {
  const t = useTranslations("backoffice.audit");
  const roles = useTranslations("backoffice.roles");
  const locale = useLocale() as Locale;
  const settings = useTranslations("backoffice.settings");
  const weekdays = useTranslations("backoffice.rounds.recurring.days.long");
  const weekday = (n: number) => weekdays(String(n) as "1");
  const action = (code: string) => {
    const key = keyOfCode(ACTION_KEYS, code);
    return key ? t(`actions.${key}` as "actions.zone_create") : code;
  };
  const entity = (code: string) => {
    const key = keyOfCode(ENTITY_KEYS, code);
    return key ? t(`entities.${key}` as "entities.zone") : code;
  };
  const role = (code: string) =>
    code === "hr" || isBackofficeRole(code)
      ? roles(code)
      : code === "driver" || code === "individual" || code === "merchant"
        ? t(`roles.${code}`)
        : code;
  const user = (e: AuditEvent) =>
    e.actor_id === null ? t("system") : (e.actor_name ?? t("deleted"));
  const field = (key: string) =>
    key.startsWith("texts.")
      ? settings(`request.${key}` as "request.texts.fr")
      : key.startsWith("place.")
        ? settings(`request.${key}` as "request.place.fr")
        : t.has(`fields.${key}` as "fields.name")
          ? t(`fields.${key}` as "fields.name")
          : null;
  /** The reference of an element: a setting has a name in the catalog. */
  const reference = (ref: string) =>
    t.has(`settings.${ref}` as "settings.cash_warn_percent")
      ? t(`settings.${ref}` as "settings.cash_warn_percent")
      : ref;
  const value = (v: Value): string => {
    switch (v.kind) {
      case "none":
        return t("none");
      case "money":
        return formatMillimes(v.millimes, locale);
      case "clock":
        return v.hhmm;
      case "phone":
        return formatPhone(v.phone);
      case "weight":
        return settings.markup("units.kilograms", { n: () => formatKg(v.grams, locale) });
      case "length":
        return settings.markup("units.centimeters", { n: () => String(v.cm) });
      case "role":
        return role(v.role);
      case "status":
        return statuses(v.status);
      case "bool":
        return t(v.value ? "yes" : "no");
      case "time":
        return formatDateParts(v.at, locale, "dateTime")
          .map((p) => p.text)
          .join("");
      case "date":
        return formatDateParts(dateOnlyToInstant(v.on), locale, "date")
          .map((p) => p.text)
          .join("");
      case "points":
        return t("points", { count: v.count });
      case "shifts":
        return v.shifts
          .map((s) =>
            t.markup("shift", {
              day: weekday(s.weekday),
              start: () => s.start,
              end: () => s.end,
              count: s.zones,
            }),
          )
          .join(t("listSeparator"));
      case "fields":
        return v.names.map((name) => field(name) ?? name).join(t("listSeparator"));
      case "word":
        return t(`words.${v.key}` as "words.state_open");
      default:
        return v.text;
    }
  };
  const statusText = useTranslations("backoffice.users.status");
  const statuses = (s: string) => statusText(s as "active");
  return { action, entity, role, user, field, reference, value, weekday };
}

/** One value on screen: amounts, codes and JSON stay left to right and never overflow. */
export function ValueText({ value }: { value: Value }) {
  const text = useAuditText();
  const t = useTranslations("backoffice.audit");
  const settings = useTranslations("backoffice.settings");
  const locale = useLocale();
  if (value.kind === "clock") return <Ltr>{value.hhmm}</Ltr>;
  if (value.kind === "phone") return <Ltr>{formatPhone(value.phone)}</Ltr>;
  if (value.kind === "weight")
    return (
      <span>
        {settings.rich("units.kilograms", { n: () => <Ltr>{formatKg(value.grams, locale)}</Ltr> })}
      </span>
    );
  if (value.kind === "length")
    return <span>{settings.rich("units.centimeters", { n: () => <Ltr>{value.cm}</Ltr> })}</span>;
  if (value.kind === "text" && value.lang)
    return (
      <span
        lang={value.lang}
        dir={value.lang === "ar" ? "rtl" : "ltr"}
        className="block text-start whitespace-pre-line [overflow-wrap:anywhere]"
      >
        {value.text}
      </span>
    );
  if (value.kind === "shifts")
    return (
      <span className="flex flex-col gap-0.5">
        {value.shifts.map((s) => (
          <span key={s.weekday}>
            {t.rich("shift", {
              day: text.weekday(s.weekday),
              start: () => <Ltr>{s.start}</Ltr>,
              end: () => <Ltr>{s.end}</Ltr>,
              count: s.zones,
            })}
          </span>
        ))}
      </span>
    );
  if (value.kind === "money") return <Money millimes={value.millimes} />;
  if (value.kind === "time") return <DateTime value={value.at} />;
  if (value.kind === "date") return <DateOnly value={value.on} />;
  if (value.kind === "json")
    return (
      <Ltr mono className="break-all whitespace-pre-wrap">
        {value.text}
      </Ltr>
    );
  return <Name>{text.value(value)}</Name>;
}

/** The "before" or "after" of an entry, one line per changed key. */
export function Entries({ entries }: { entries: Entry[] }) {
  const t = useTranslations("backoffice.audit");
  const text = useAuditText();
  return (
    <span className="flex min-w-0 flex-col gap-0.5 break-words">
      {entries.map((entry) => (
        <span key={entry.key ?? ""}>
          {entry.key === null ? (
            <ValueText value={entry.value} />
          ) : (
            t.rich("entry", {
              field: () => text.field(entry.key!) ?? <Ltr mono>{entry.key}</Ltr>,
              value: () => <ValueText value={entry.value} />,
            })
          )}
        </span>
      ))}
    </span>
  );
}
