"use client";

import { useLocale, useTranslations } from "next-intl";
import { Select, type SelectProps } from "@fastgo/ui";
import type { Catalog } from "@/lib/data/ports";
import { delegationGroups } from "@/lib/order/funnel";

/** The délégations of the catalog, by governorate (GH-158). Inside a Field, which wires the label. */
export function DelegationSelect({
  zones,
  ...props
}: { zones: Catalog["zones"] } & Omit<SelectProps, "children">) {
  const t = useTranslations("order.address");
  const locale = useLocale();
  return (
    <Select {...props}>
      <option value="">{t("delegationPlaceholder")}</option>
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
