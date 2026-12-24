"use client";

import { startTransition, useEffect, useOptimistic, useRef } from "react";

/**
 * Filters kept in the address. They are shown at once and the next change starts from them, so filters picked quickly one after the
 * other are all kept. The address is written with the History API, which Next follows, and not with the router: only the browser reads
 * these filters, and a router change that a newer one replaces can load the page again at its older address.
 *
 * After a wait (an answer of the API), start from `current()`: `filters` is then the one of the render that started the wait.
 * An answer that comes once the person has left the screen writes nothing: the address is the one of another page.
 */
export function useAddressFilters<T extends object>(
  fromAddress: T,
  search: (filters: T) => string,
): [filters: T, go: (next: T, how?: "push" | "replace") => void, current: () => T] {
  const [filters, show] = useOptimistic(fromAddress);
  const latest = useRef(filters);
  useEffect(() => {
    latest.current = filters;
  });
  const home = useRef<string | null>(null);
  useEffect(() => {
    home.current = window.location.pathname;
    return () => {
      home.current = null;
    };
  }, []);
  const go = (next: T, how: "push" | "replace" = "push") =>
    startTransition(() => {
      if (home.current !== window.location.pathname) return;
      const query = search(next);
      const { pathname, search: shown } = window.location;
      const address = query ? `${pathname}?${query}` : pathname;
      show(next);
      // The same filters again are not one more page to go back through.
      const write = address === pathname + shown ? "replaceState" : (`${how}State` as const);
      window.history[write](null, "", address);
    });
  return [filters, go, () => latest.current];
}
