"use client";

import { useLocale, useTranslations } from "next-intl";
import { Select, type SelectProps } from "@fastgo/ui";
import type { Catalog } from "@/lib/data/ports";
import { delegationGroups } from "@/lib/order/funnel";

/** The délégations of the catalog, by governorate (GH-158). Inside a Field, which wires the label,
 * or with its own `aria-label`. */
export function DelegationSelect({
  zones,
  emptyLabel,
  ...props
}: {
  zones: Catalog["zones"];
  /** The text of the empty choice; "Choisir une délégation" when not given. */
  emptyLabel?: string;
} & Omit<SelectProps, "children">) {
  const t = useTranslations("order.address");
  const locale = useLocale();
  return (
    <Select {...props}>
      <option value="">{emptyLabel ?? t("delegationPlaceholder")}</option>
      {delegationGroups(zones, locale, (key) => t(`governorates.${key}`)).map((group) => (
        <optgroup key={group.label} label={group.label}>
          {group.zones.map((zone) => (
            <option key={zone.id} value={zone.id}>
              {zone.label}
            </option>
          ))}
        </optgroup>
      ))}
    </Select>
  );
}
