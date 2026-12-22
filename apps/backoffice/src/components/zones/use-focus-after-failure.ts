"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * A locked form drops the focus: once a save ends and the form is still there, it goes to the error message, or to Save when there is
 * none. A field that took the focus meanwhile (a name already taken) keeps it.
 */
export function useFocusAfterFailure(
  busy: boolean,
  message: RefObject<HTMLElement | null>,
  /** Holds the `data-save` button. */
  form: RefObject<HTMLElement | null>,
) {
  const was = useRef(busy);
  useEffect(() => {
    const ended = was.current && !busy;
    was.current = busy;
    if (!ended) return;
    if (message.current) message.current.focus();
    else if (!document.activeElement || document.activeElement === document.body)
      form.current?.querySelector<HTMLElement>("[data-save]")?.focus();
  }, [busy, message, form]);
}
