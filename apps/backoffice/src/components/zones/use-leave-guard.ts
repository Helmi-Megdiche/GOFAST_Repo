"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { closeBackGate } from "@/lib/back-gate";

/** The parts of the Navigation API used here: TypeScript's DOM library may not have it. */
type Traversal = Event & {
  readonly navigationType: string;
  readonly destination: {
    readonly url: string;
    readonly key: string;
    readonly sameDocument: boolean;
  };
};
type BrowserNavigation = {
  readonly currentEntry: { readonly key: string } | null;
  addEventListener(type: "navigate", listener: (e: Traversal) => void): void;
  removeEventListener(type: "navigate", listener: (e: Traversal) => void): void;
  traverseTo(key: string): unknown;
};

/** Another page than the one on screen. `zone` (A17) and `vue` (A07) say what is on screen. */
function elsewhere(url: URL): boolean {
  const here = new URLSearchParams(window.location.search);
  return (
    url.pathname !== window.location.pathname ||
    ["zone", "vue"].some((name) => url.searchParams.get(name) !== here.get(name))
  );
}

/**
 * While `active`, leaving the page asks first. A reload or a closed tab gets the browser's own question (`beforeunload`). A click on a
 * link to another page (sidebar, language), or to this one with another `?zone` or `?vue`, is held and `ask` receives what goes there. So is a
 * click on the sign-out button (`data-sign-out`), for `ask` to run `signOut`.
 *
 * The browser's Back button is held the same way through the Navigation API. Chrome lets a page hold it once per click or key press: a second
 * Back, pressed while the question is open, moves. The router is then not told, so the page and its edit stay on screen, the browser is sent
 * back to the entry it left, and `ask` is called again (#668). Without the Navigation API, Back leaves unasked.
 */
export function useLeaveGuard(
  active: boolean,
  ask: (go: () => void, signingOut?: boolean) => void,
  signOut: () => void,
) {
  const router = useRouter();
  const asking = useRef(ask);
  const leave = useRef(signOut);
  // The history entry `ask` was told to go to: it is not asked about again.
  const allowed = useRef<string | null>(null);
  useEffect(() => {
    asking.current = ask;
    leave.current = signOut;
  });
  useEffect(() => {
    // A leave of an earlier edit, whose own listener was gone before its event, allows nothing now.
    allowed.current = null;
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
      if (url.origin !== window.location.origin || !elsewhere(url)) return;
      e.preventDefault();
      asking.current(() => router.push(`${url.pathname}${url.search}${url.hash}`));
    };
    const navigation = (window as unknown as { navigation?: BrowserNavigation }).navigation;
    // A Back that could not be held: the entry with the edit, and the one the browser was going to.
    let left: { home: string; to: string } | null = null;
    const askFor = (key: string) =>
      asking.current(() => {
        allowed.current = key;
        navigation?.traverseTo(key);
      });
    const onNavigate = (e: Traversal) => {
      if (e.navigationType !== "traverse") return;
      const { url, key, sameDocument } = e.destination;
      if (left) {
        // On the way back to the edit, or one more Back before getting there.
        if (key !== left.home) left.to = key;
        return;
      }
      if (allowed.current === key) {
        allowed.current = null;
        return;
      }
      if (!elsewhere(new URL(url))) return;
      if (e.cancelable) {
        e.preventDefault();
        askFor(key);
        return;
      }
      // Another document: `beforeunload` asks.
      const home = navigation?.currentEntry?.key;
      if (sameDocument && home) left = { home, to: key };
    };
    // Before the router: see `back-gate.ts`.
    const onPopState = (e: PopStateEvent) => {
      if (!left) return;
      e.stopImmediatePropagation();
      if (navigation?.currentEntry?.key !== left.home) {
        navigation?.traverseTo(left.home);
        return;
      }
      const { to } = left;
      left = null;
      askFor(to);
    };
    navigation?.addEventListener("navigate", onNavigate);
    const openGate = closeBackGate(onPopState);
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      navigation?.removeEventListener("navigate", onNavigate);
      openGate();
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [active, router]);
}
