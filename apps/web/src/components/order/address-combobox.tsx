"use client";

import { useState, type ComponentProps } from "react";
import { useLocale } from "next-intl";
import { AddressCombobox as PlaceCombobox } from "@fastgo/ui/address";
import { pricingPort } from "@/lib/data";
import { zoneName } from "@/lib/order/funnel";
import { useCatalog } from "./use-catalog";

/** CMD-02: the address search of `@fastgo/ui/address` on this app's API and catalog. */
export function AddressCombobox(
  props: Omit<ComponentProps<typeof PlaceCombobox>, "search" | "delegationName">,
) {
  const locale = useLocale();
  // The catalog names the délégations: read once a place is found, not when the field opens.
  const [found, setFound] = useState(false);
  const { catalog } = useCatalog(found);
  return (
    <PlaceCombobox
      {...props}
      search={async (text, signal) => {
        const answer = await pricingPort().searchAddresses(text, signal);
        if (answer.status === "ok" && answer.suggestions.length > 0) setFound(true);
        return answer;
      }}
      delegationName={(zoneId) => zoneName(catalog, zoneId, locale, "")}
    />
  );
}
