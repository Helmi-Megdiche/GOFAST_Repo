"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import type { FeesForm, LineForm, PriceErrors } from "@/lib/price-grids";
import { FeeFields, LineFields } from "./grid-fields";
import { RaiseBase } from "./raise-base";
import type { Catalog } from "./shared";

/** The two cards of a form that sets prices: the lines per offer and zone, then the fees (a new grid, a merchant quote). */
export function PriceCards({
  lines,
  fees,
  errors,
  catalog,
  onChange,
  onLineCount,
  children,
  narrow,
}: {
  narrow?: boolean;
  lines: LineForm[];
  fees: FeesForm;
  errors: PriceErrors | null;
  catalog: Catalog;
  onChange: (patch: { lines?: LineForm[]; fees?: FeesForm }) => void;
  /** A line came or went: the errors are kept by position, so they no longer fit. */
  onLineCount: () => void;
  /** Under the lines. */
  children?: ReactNode;
}) {
  const t = useTranslations("backoffice.pricing.form");
  return (
    <>
      <Card as="section" aria-labelledby="grid-lines" className="flex flex-col gap-4">
        <h2 id="grid-lines" className="text-h4">
          {t("lines")}
        </h2>
        <RaiseBase lines={lines} onChange={(next) => onChange({ lines: next })} />
        <LineFields
          lines={lines}
          errors={errors?.lines ?? []}
          noLines={errors?.noLines === true}
          catalog={catalog}
          narrow={narrow}
          onChange={(next) => {
            if (next.length !== lines.length) onLineCount();
            onChange({ lines: next });
          }}
        />
        {children}
      </Card>
      <Card as="section" aria-labelledby="grid-fees" className="flex flex-col gap-3">
        <h2 id="grid-fees" className="text-h4">
          {t("fees")}
        </h2>
        <p className="text-sm text-muted">{t("feesHint")}</p>
        <FeeFields
          fees={fees}
          errors={errors?.fees ?? {}}
          onChange={(next) => onChange({ fees: next })}
        />
      </Card>
    </>
  );
}

/** After a refused submit (`flag`), the focus goes to the first field in error. */
export function useFocusInvalid() {
  const [attempt, setAttempt] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (attempt === 0) return;
    form.current
      ?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid-target]')
      ?.focus();
  }, [attempt]);
  return { form, flag: () => setAttempt((n) => n + 1) };
}
