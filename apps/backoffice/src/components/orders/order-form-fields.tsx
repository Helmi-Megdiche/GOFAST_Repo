"use client";

import { useLocale, useTranslations } from "next-intl";
import { Select, type SelectProps } from "@fastgo/ui";
import { slotDay, type Slot } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";

// The pickers and the field error that the two order forms share: A04 (the order by phone) and the edit screen (BO-04 DR06).

export function FieldError({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="text-2xs font-medium text-danger">
      {children}
    </p>
  );
}

/** Inside a Field: the id, the required mark and the error links of the Field go to the select (`rest`). */
export type PickerProps = Omit<SelectProps, "value" | "onChange" | "children"> & {
  placeholder: string;
  value: string;
  onChange: (id: string) => void;
};

export function ZoneSelect({
  zones,
  placeholder,
  value,
  onChange,
  ...rest
}: PickerProps & { zones: { id: string; label: string }[] }) {
  return (
    <Select {...rest} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {zones.map((zone) => (
        <option key={zone.id} value={zone.id}>
          {zone.label}
        </option>
      ))}
    </Select>
  );
}

export function SlotSelect({
  slots,
  placeholder,
  label,
  value,
  onChange,
  ...rest
}: PickerProps & { slots: Slot[]; label: (slot: Slot) => string }) {
  return (
    <Select {...rest} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {slots.map((slot) => (
        <option key={slot.id} value={slot.id}>
          {label(slot)}
        </option>
      ))}
    </Select>
  );
}

/** "Aujourd'hui, de 11 h à 13 h": the day is worked out from the start instant at display time (as the web). Times in Africa/Tunis. */
export function useSlotLabel() {
  const t = useTranslations("order.slot");
  const locale = useLocale() as Locale;
  return (now: number) => (slot: Slot) => {
    const times = {
      start: formatDate(slot.startUtc, locale, "time"),
      end: formatDate(slot.endUtc, locale, "time"),
    };
    const day = slotDay(slot, now);
    return day === "other"
      ? t("onDate", { ...times, date: formatDate(slot.startUtc, locale, "date") })
      : t(day, times);
  };
}
