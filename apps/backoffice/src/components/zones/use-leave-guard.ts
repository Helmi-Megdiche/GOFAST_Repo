"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

/**
 * While `active`, leaving the page asks first. A reload or a closed tab gets the browser's own question (`beforeunload`). A click on a
 * link to another page (sidebar, language), or to this one with another `?zone` or `?vue`, is held and `ask` receives what goes there. So is a
 * click on the sign-out button (`data-sign-out`), for `ask` to run `signOut`. The browser's Back button is not caught.
 */
export function useLeaveGuard(
  active: boolean,
  ask: (go: () => void, signingOut?: boolean) => void,
  signOut: () => void,
) {
  const router = useRouter();
  const asking = useRef(ask);
  const leave = useRef(signOut);
  useEffect(() => {
    asking.current = ask;
    leave.current = signOut;
  });
  useEffect(() => {
    if (!active) return;
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    // Captured before the link's own handler, which leaves a prevented click alone.
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      // The user menu closes and takes its button with it: `signOut` does what the button would have done.
      if ((e.target as Element).closest?.("[data-sign-out]")) {
        e.preventDefault();
        e.stopPropagation();
        asking.current(() => leave.current(), true);
        return;
      }
      const link = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download"))
        return;
      const url = new URL(link.href);
      if (url.origin !== window.location.origin) return;
      const here = new URLSearchParams(window.location.search);
      // `zone` (A17) and `vue` (A07) say what is on screen.
      if (
        url.pathname === window.location.pathname &&
        ["zone", "vue"].every((name) => url.searchParams.get(name) === here.get(name))
      )
        return;
      e.preventDefault();
      asking.current(() => router.push(`${url.pathname}${url.search}${url.hash}`));
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [active, router]);
}
