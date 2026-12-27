"use client";

import type { ComponentProps } from "react";
import BasePinMap from "@fastgo/ui/address/pin-map";
import { pricingPort } from "@/lib/data";

/** CMD-02: the pin map of `@fastgo/ui/address` on this app's délégation shapes. Loads MapLibre. */
export default function PinMap(props: Omit<ComponentProps<typeof BasePinMap>, "loadOutlines">) {
  return <BasePinMap {...props} loadOutlines={() => pricingPort().loadOutlines()} />;
}
