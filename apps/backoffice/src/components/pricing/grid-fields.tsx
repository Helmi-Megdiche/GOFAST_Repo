"use client";

import { useTranslations } from "next-intl";
import { Button, Field, Icon, Input, Select } from "@fastgo/ui";
import {
  SERVICE_CODES,
  emptyLine,
  type FeeErrors,
  type FeesForm,
  type LineErrors,
  type LineForm,
} from "@/lib/price-grids";
import { useZones, type Catalog } from "./shared";

/** The price lines of a new grid: one group per service and arrival zone. */
export function LineFields({
  lines,
  errors,
  noLines,
  catalog,
  onChange,
  narrow = false,
}: {
  /** The form shares the page with something beside it: two columns at most. */
  narrow?: boolean;
  lines: LineForm[];
  errors: LineErrors[];
  noLines: boolean;
  catalog: Catalog;
  onChange: (lines: LineForm[]) => void;
}) {
  const t = useTranslations("backoffice.pricing.form");
  const prices = useTranslations("backoffice.pricing.prices");
  const offers = useTranslations("offers");
  const zones = useZones(catalog.zones);
  return (
    <div className="flex flex-col gap-4">
      {lines.map((line, index) => {
        const n = index + 1;
        const error = errors[index] ?? {};
        const set = (patch: Partial<LineForm>) =>
          onChange(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));
        return (
          <fieldset
            key={index}
            data-line={n}
            className={`m-0 grid min-w-0 items-start gap-3 rounded-lg border border-line p-4 sm:grid-cols-2 ${narrow ? "" : "xl:grid-cols-[1fr_1.6fr_1fr_1fr_auto]"}`}
          >
            <legend className="px-1 text-xs font-semibold text-muted">{t("line", { n })}</legend>
            <Field label={t("offer")} error={error.service ? t("duplicate") : undefined}>
              <Select
                value={line.service}
                onChange={(e) => set({ service: e.target.value as LineForm["service"] })}
              >
                {SERVICE_CODES.map((code) => (
                  <option key={code} value={code}>
                    {offers(`${code}.name`)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t("zone")}>
              <Select value={line.zoneId} onChange={(e) => set({ zoneId: e.target.value })}>
                <option value="">{prices("allZones")}</option>
                {line.zoneId && !zones.some((z) => z.id === line.zoneId) ? (
                  <option value={line.zoneId}>{prices("zoneInactive")}</option>
                ) : null}
                {zones.map((zone) => (
                  <option key={zone.id} value={zone.id}>
                    {zone.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Amount
              label={t("base")}
              required
              value={line.base}
              error={
                error.base ? t(error.base === "required" ? "priceRequired" : "amount") : undefined
              }
              onChange={(base) => set({ base })}
            />
            <Amount
              label={t("packaging")}
              value={line.packaging}
              error={error.packaging ? t("amount") : undefined}
              onChange={(packaging) => set({ packaging })}
            />
            <Button
              size="sm"
              variant="ghost"
              className={`justify-self-end ${narrow ? "sm:col-span-2" : "xl:mt-[26px]"}`}
              aria-label={t("removeOf", { n })}
              onClick={() => onChange(lines.filter((_, i) => i !== index))}
            >
              {t("remove")}
            </Button>
          </fieldset>
        );
      })}
      {noLines && lines.length === 0 ? (
        <p role="alert" className="text-sm font-medium text-danger">
          {t("noLines")}
        </p>
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        className="self-start"
        data-add-line
        data-invalid-target={noLines && lines.length === 0 ? "" : undefined}
        onClick={() => onChange([...lines, emptyLine()])}
      >
        <Icon name="plus" size="sm" />
        {t("add")}
      </Button>
    </div>
  );
}

function Amount({
  label,
  value,
  error,
  required,
  onChange,
}: {
  label: string;
  value: string;
  error?: string;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} error={error} required={required}>
      <Input
        dir="ltr"
        inputMode="decimal"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

export function FeeFields({
  fees,
  errors,
  onChange,
}: {
  fees: FeesForm;
  errors: FeeErrors;
  onChange: (fees: FeesForm) => void;
}) {
  const t = useTranslations("backoffice.pricing.form");
  const field = (key: keyof FeesForm, label: "distance" | "weightKg" | "perKg" | "fragile") => (
    <Field
      label={t(label)}
      error={errors[key] ? t(errors[key] === "weight" ? "weightInvalid" : "amount") : undefined}
    >
      <Input
        dir="ltr"
        inputMode={key === "weightKg" ? "numeric" : "decimal"}
        autoComplete="off"
        value={fees[key]}
        onChange={(e) => onChange({ ...fees, [key]: e.target.value })}
      />
    </Field>
  );
  return (
    <div className="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {field("distance", "distance")}
      {field("weightKg", "weightKg")}
      {field("perKg", "perKg")}
      {field("fragile", "fragile")}
    </div>
  );
}
