"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { Checkbox, Field, Input, Select } from "@fastgo/ui";
import {
  GOVERNORATES,
  NAME_FIELDS,
  NAME_MAX,
  parseCapacity,
  type Governorate,
  type NameField,
  type ZoneForm,
} from "@/lib/zones";

const LABELS = { name: "nameFr", name_ar: "nameAr", name_en: "nameEn" } as const;
const LANGS = { name: "fr", name_ar: "ar", name_en: "en" } as const;
export const GOVERNORATE_KEYS = {
  Tunis: "tunis",
  Ariana: "ariana",
  "Ben Arous": "benArous",
  Manouba: "manouba",
} as const;

/** The names the server refused as taken, with what was sent: a field says it until it is changed. */
export type TakenNames = { fields: NameField[]; form: ZoneForm };

/** The names in the three languages, the governorate and the capacity (GES-09); `withActive` for a new zone. */
export function ZoneFields({
  form,
  onChange,
  showMissing,
  taken,
  withActive,
}: {
  form: ZoneForm;
  onChange: (form: ZoneForm) => void;
  showMissing: boolean;
  taken?: TakenNames | null;
  withActive?: boolean;
}) {
  const t = useTranslations("backoffice.zones");
  const error = (field: NameField) =>
    showMissing && !form[field].trim()
      ? t("form.nameRequired")
      : taken?.fields.includes(field) && taken.form[field].trim() === form[field].trim()
        ? t("errors.nameTaken")
        : undefined;
  const fields = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (taken) fields.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [taken]);
  return (
    <div ref={fields} className="flex flex-col gap-3">
      {NAME_FIELDS.map((field) => (
        <Field key={field} label={t(`panel.${LABELS[field]}`)} required error={error(field)}>
          <Input
            dir={field === "name_ar" ? "rtl" : "ltr"}
            lang={LANGS[field]}
            maxLength={NAME_MAX}
            autoComplete="off"
            value={form[field]}
            onChange={(e) => onChange({ ...form, [field]: e.target.value })}
          />
        </Field>
      ))}
      <Field label={t("panel.governorate")} required>
        <Select
          value={form.governorate}
          onChange={(e) => onChange({ ...form, governorate: e.target.value as Governorate })}
        >
          {GOVERNORATES.map((g) => (
            <option key={g} value={g}>
              {t(`governorates.${GOVERNORATE_KEYS[g]}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t("form.capacity")}
        hint={t("form.capacityHint")}
        error={parseCapacity(form.capacity) === undefined ? t("form.capacityInvalid") : undefined}
      >
        <Input
          dir="ltr"
          inputMode="numeric"
          autoComplete="off"
          data-bad={parseCapacity(form.capacity) === undefined || undefined}
          value={form.capacity}
          onChange={(e) => onChange({ ...form, capacity: e.target.value })}
        />
      </Field>
      {withActive ? (
        <Checkbox
          label={t("form.active")}
          checked={form.active}
          onChange={(e) => onChange({ ...form, active: e.target.checked })}
        />
      ) : null}
    </div>
  );
}
