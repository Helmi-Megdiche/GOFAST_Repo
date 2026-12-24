"use client";

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { Field, Select } from "@fastgo/ui";
import { type Slot } from "@fastgo/domain";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { now } from "@/lib/order/clock";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { useSlotLabel } from "./slot-label";

/** The app asks the collection slot with the service (AC09), not on the first step. */
export function PickupSlotField({
  slot,
  error,
  onChange,
}: {
  slot: Slot | null;
  error: string | undefined;
  onChange: (slot: Slot | null) => void;
}) {
  const t = useTranslations("order.sender");
  const message = useErrorMessage();
  const slotLabel = useSlotLabel();
  const slots = useMemo(() => exampleAvailableSlots(now()), []);
  const value = slots.find((item) => item.id === slot?.id)?.id ?? "";
  return (
    <Field label={t("slot")} hint={t("slotExample")} error={message(error)} required>
      <Select
        name="pickup-slot"
        value={value}
        onChange={(event) => onChange(slots.find((item) => item.id === event.target.value) ?? null)}
      >
        {value === "" ? <option value="">{t("slotPlaceholder")}</option> : null}
        {slots.map((item) => (
          <option key={item.id} value={item.id}>
            {slotLabel(item)}
          </option>
        ))}
      </Select>
    </Field>
  );
}
