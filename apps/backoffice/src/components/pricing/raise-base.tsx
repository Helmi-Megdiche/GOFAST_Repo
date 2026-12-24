"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Field, Input, Select } from "@fastgo/ui";
import type { LineForm } from "@/lib/price-grids";
import { raiseBase } from "@/lib/price-simulation";

/** BO-14: one percentage on the base of every line of a service, so a change is typed once. */
export function RaiseBase({
  lines,
  onChange,
}: {
  lines: LineForm[];
  onChange: (lines: LineForm[]) => void;
}) {
  const t = useTranslations("backoffice.pricing.form.raise");
  const offers = useTranslations("offers");
  const locale = useLocale() as Locale;
  const [picked, setPicked] = useState<LineForm["service"] | null>(null);
  const [percent, setPercent] = useState("");
  const [outcome, setOutcome] = useState<"percent" | "base" | "done" | null>(null);
  const services = [...new Set(lines.map((line) => line.service))];
  const service = picked && services.includes(picked) ? picked : services[0];
  if (!service) return null;

  const apply = () => {
    const out = raiseBase(lines, service, percent, locale);
    setOutcome(out.ok ? "done" : out.error);
    if (!out.ok) return;
    // Emptied, so a second press does not raise the prices twice.
    setPercent("");
    onChange(out.lines);
  };

  return (
    <div data-raise className="flex flex-col gap-1.5">
      <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,14rem)_auto]">
        <Field label={t("service")}>
          <Select
            value={service}
            onChange={(e) => {
              setPicked(e.target.value as LineForm["service"]);
              setOutcome(null);
            }}
          >
            {services.map((code) => (
              <option key={code} value={code}>
                {offers(`${code}.name`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t("percent")}
          hint={t("hint")}
          error={outcome === "percent" ? t("invalid") : outcome === "base" ? t("base") : undefined}
        >
          <Input
            dir="ltr"
            inputMode="decimal"
            autoComplete="off"
            value={percent}
            onChange={(e) => {
              setPercent(e.target.value);
              setOutcome(null);
            }}
            // Enter applies: it must not send the form this field sits in.
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              apply();
            }}
          />
        </Field>
        <Button variant="secondary" className="justify-self-start sm:mt-[22px]" onClick={apply}>
          {t("apply")}
        </Button>
      </div>
      <p role="status" className="text-2xs font-medium text-success empty:hidden">
        {outcome === "done" ? t("done") : null}
      </p>
    </div>
  );
}
