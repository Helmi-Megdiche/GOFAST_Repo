"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { readView, writeView, type DispatchView } from "@/lib/dispatch-view";

const listeners = new Set<() => void>();
/** The choice made on this page: it stands when the device refuses to store it (private browsing, a full storage). */
let chosen: DispatchView | null = null;
/** The switch that was used is gone with its layout: the one of the new layout takes the focus. */
let refocus = false;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = (): DispatchView => chosen ?? readView(() => window.localStorage);
/** Unknown on the server: nothing is drawn there, so no layout is shown before the stored one. */
const unknown = () => null;

export const useDispatchView = (): DispatchView | null =>
  useSyncExternalStore<DispatchView | null>(subscribe, snapshot, unknown);

/** A quiet button in the head of A06: to the three columns, and back. The choice stays on this device. */
export function ViewSwitch({ view }: { view: DispatchView }) {
  const t = useTranslations("backoffice.dispatch.view");
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!refocus) return;
    refocus = false;
    button.current?.focus();
  }, []);
  return (
    <button
      ref={button}
      type="button"
      onClick={() => {
        chosen = view === "present" ? "columns" : "present";
        writeView(() => window.localStorage, chosen);
        refocus = true;
        listeners.forEach((tell) => tell());
      }}
      className="inline-flex min-h-9 cursor-pointer items-center rounded-sm px-1 text-sm font-medium text-orange-dark underline focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      {t(view === "present" ? "try" : "back")}
    </button>
  );
}
