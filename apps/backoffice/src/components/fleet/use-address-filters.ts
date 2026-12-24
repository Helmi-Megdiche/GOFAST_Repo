"use client";

import { startTransition, useOptimistic } from "react";
import { usePathname, useRouter } from "@/i18n/navigation";

/**
 * Filters kept in the address. The address follows a change only once the page has answered, so the filters just picked are shown at
 * once and the next change starts from them: a second filter picked in between would otherwise drop the first.
 */
export function useAddressFilters<T extends object>(
  fromAddress: T,
  search: (filters: T) => string,
): [filters: T, go: (next: T, how?: "push" | "replace") => void] {
  const router = useRouter();
  const pathname = usePathname();
  const [filters, show] = useOptimistic(fromAddress);
  const go = (next: T, how: "push" | "replace" = "push") =>
    startTransition(() => {
      show(next);
      router[how](`${pathname}?${search(next)}`, { scroll: false });
    });
  return [filters, go];
}
