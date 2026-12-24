"use client";

import { startTransition, useOptimistic } from "react";

/**
 * Filters kept in the address. They are shown at once and the next change starts from them, so filters picked quickly one after the
 * other are all kept. The address is written with the History API, which Next follows, and not with the router: only the browser reads
 * these filters, and a router change that a newer one replaces can load the page again at its older address.
 */
export function useAddressFilters<T extends object>(
  fromAddress: T,
  search: (filters: T) => string,
): [filters: T, go: (next: T, how?: "push" | "replace") => void] {
  const [filters, show] = useOptimistic(fromAddress);
  const go = (next: T, how: "push" | "replace" = "push") =>
    startTransition(() => {
      show(next);
      window.history[`${how}State`](null, "", `${window.location.pathname}?${search(next)}`);
    });
  return [filters, go];
}
