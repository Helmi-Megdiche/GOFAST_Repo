"use client";

import { useCallback, useEffect, useRef } from "react";

export type FocusBack = {
  /** The button that opened the dialog, as a CSS selector: the new reading mounts it anew. */
  opener: string;
  /** The card that takes the focus, on its h2, when that button is gone or disabled. */
  card?: string | null;
};

/**
 * After a dialog that made the list be read again: the focus, which fell to the page, goes back once `ready` is true again. Call the
 * returned function when such a dialog closes. A person who has moved elsewhere in the meantime keeps their place.
 */
export function useFocusBack(ready: boolean): (to: FocusBack) => void {
  const wanted = useRef<FocusBack | null>(null);
  useEffect(() => {
    const to = wanted.current;
    if (!ready || !to) return;
    wanted.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    let target = document.querySelector<HTMLElement>(to.opener);
    if (!target || target.matches(":disabled")) {
      target =
        (to.card ? document.querySelector<HTMLElement>(`${to.card} h2`) : null) ??
        document.querySelector<HTMLElement>("main h1");
      target?.setAttribute("tabindex", "-1");
    }
    target?.focus();
  }, [ready]);
  return useCallback((to) => {
    wanted.current = to;
  }, []);
}
