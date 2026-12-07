"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { useRouter } from "@/i18n/navigation";
import { signInUrl } from "@/lib/api/unauthorized";
import { ordersPort } from "@/lib/data";
import { now } from "@/lib/order/clock";
import {
  editDraft,
  emptyDraft,
  isDraftLocked,
  loadDraft,
  saveDraft,
  startDraft,
  type OrderDraft,
} from "@/lib/order/draft";
import { redirectFor, STEP_PATHS, type StepId } from "@/lib/order/steps";
import { markStepChange } from "./step-heading";

/**
 * GH-143 (RV-33): a screen showing the draft `key` reacts when it is locked, by this page's own 401 or
 * another tab's (the "storage" event): `hide` takes it off the screen, then sign-in leads to `path`.
 */
export function useLeaveWhenLocked(key: string | undefined, path: string, hide: () => void): void {
  const locale = useLocale();
  useEffect(() => {
    if (!key) return;
    const check = () => {
      if (!isDraftLocked(key)) return;
      hide();
      window.location.assign(signInUrl(locale, `/${locale}${path}`));
    };
    window.addEventListener("storage", check);
    return () => window.removeEventListener("storage", check);
  }, [key, path, hide, locale]);
}

/**
 * Loads the draft for a step and applies the step guard: someone who opens a later step directly
 * goes to the first incomplete one (and an out-of-zone address goes to W17). While the draft loads
 * the page shows its h1 and a busy placeholder.
 */
export function useOrderStep(step: StepId) {
  const router = useRouter();
  const locale = useLocale();
  const [draft, setDraft] = useState<OrderDraft | null>(null);
  const shown = useRef<OrderDraft | null>(null);
  // The empty draft shown while another one is locked (GH-143): not saved until it is changed.
  const unsaved = useRef(false);

  /** Reads the saved draft again and applies the guard (on open, and after a refused edit). */
  const reload = useCallback(() => {
    const loaded = loadDraft();
    const target = redirectFor(loaded, step, now());
    if (target) {
      router.replace(STEP_PATHS[target]);
      return;
    }
    // W11 with no draft yet: save the empty one, so an edit can tell "new" from "cleared elsewhere".
    // Not over a locked draft: opening the step must not destroy it (GH-143).
    unsaved.current = !loaded && isDraftLocked();
    const next = loaded ?? (unsaved.current ? emptyDraft() : saveDraft(emptyDraft()));
    shown.current = next;
    setDraft(next);
  }, [router, step]);

  useEffect(() => {
    // The draft lives in localStorage, read after mount.
    reload();
  }, [reload]);

  const hide = useCallback(() => setDraft(null), []);
  useLeaveWhenLocked(draft?.idempotencyKey, STEP_PATHS[step], hide);

  const show = useCallback((next: OrderDraft) => {
    shown.current = next;
    setDraft(next);
  }, []);

  /**
   * Saves a change right away (a reload keeps it, CMD-07), merged into the latest saved draft.
   * Refused when another tab cleared the draft (its order is shown if it exists) or is waiting for
   * an order answer (R202): this tab then shows what is saved instead. When this tab's draft was
   * locked by an ended session, the next change goes to sign-in and back here (GH-143).
   */
  const save = useCallback(
    (change: (draft: OrderDraft) => OrderDraft) => {
      const mine = shown.current;
      if (mine && isDraftLocked(mine.idempotencyKey)) {
        window.location.assign(signInUrl(locale, window.location.pathname));
        return;
      }
      if (mine && unsaved.current && loadDraft() == null) {
        const started = startDraft(mine, change);
        unsaved.current = started === mine;
        show(started);
        return;
      }
      const next = mine ? editDraft(mine.idempotencyKey, change) : null;
      if (next) {
        show(next);
        return;
      }
      if (mine && loadDraft() == null) {
        void ordersPort()
          .findOrderByKey(mine.idempotencyKey)
          .then((code) => {
            if (code) router.replace(`/commander/confirmation?n=${code}`);
            else reload();
          });
        return;
      }
      reload();
    },
    [locale, reload, router, show],
  );

  const goTo = useCallback(
    (target: keyof typeof STEP_PATHS) => {
      markStepChange();
      router.push(STEP_PATHS[target]);
    },
    [router],
  );

  return { draft, save, goTo, reload };
}
