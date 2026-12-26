"use client";

import { useId, useSyncExternalStore, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Select } from "@fastgo/ui";
import {
  LABEL_FORMATS,
  readLabelFormat,
  subscribeLabelFormat,
  writeLabelFormat,
  type LabelFormat,
} from "@/lib/label-format";

const NAMES = { a6: "formatA6", thermal: "formatThermal" } as const;

/** The label format of this device; the server and the first render say A6. */
const useLabelFormat = () =>
  useSyncExternalStore(subscribeLabelFormat, readLabelFormat, (): LabelFormat => "a6");

/** PRO-06 BO-08: a label button with the choice of its format beside it. The hint on the print window comes with the thermal format. */
export function LabelPrint({
  disabled = false,
  children,
}: {
  disabled?: boolean;
  children: (format: LabelFormat) => ReactNode;
}) {
  const t = useTranslations("parcelLabels");
  const label = useTranslations("backoffice.orders.list.labels")("format");
  const format = useLabelFormat();
  const hint = useId();
  return (
    <div className="flex max-w-full flex-col items-start gap-1">
      <div className="flex max-w-full flex-wrap items-center gap-2">
        <Select
          aria-label={label}
          aria-describedby={format === "thermal" ? hint : undefined}
          value={format}
          disabled={disabled}
          onChange={(event) => writeLabelFormat(event.target.value as LabelFormat)}
          className="sm:h-9 sm:text-xs"
        >
          {LABEL_FORMATS.map((value) => (
            <option key={value} value={value}>
              {t(NAMES[value])}
            </option>
          ))}
        </Select>
        {children(format)}
      </div>
      {format === "thermal" ? (
        <p id={hint} className="max-w-xs text-xs text-muted">
          {t("thermalHint")}
        </p>
      ) : null}
    </div>
  );
}
