"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

/**
 * A modal dialog on the native `<dialog>`: `showModal()` gives the focus handling, the Escape key,
 * the inert page behind it and the focus return to the opener, so there is no `role`, trap or scroll
 * lock to add. The caller owns `open` and gets `onClose` for every way it closes (Escape, a button
 * of the actions form, `open` turning false).
 *
 * `actions` sit in a `<form method="dialog">`: a button of `type="submit"` closes the dialog by
 * itself. Give `autoFocus` to the safe button: it is the one that takes the focus when it opens.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  actions,
  locked = false,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  actions: ReactNode;
  /** True while a request runs: Escape does not close the dialog, so the outcome is not lost. */
  locked?: boolean;
  /** For content that needs room (a picture): up to 880 px. */
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  /** The caller already knows about the closing that the next `close` event reports. */
  const told = useRef(false);
  const tell = useRef(onClose);
  useEffect(() => {
    tell.current = onClose;
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) {
      // Told at once here too: Back can ask again before the late `close` event, which would then drop the new question (#668).
      dialog.close();
      told.current = true;
      tell.current();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => {
        const known = told.current;
        told.current = false;
        // The browser sends `close` a moment after closing: opened again in between, this event is about the time before.
        if (known || ref.current?.open) return;
        // Chromium closes a dialog on a second Escape even when `cancel` was prevented: while locked it opens again, so the outcome shows.
        if (locked && open) ref.current?.showModal();
        else onClose();
      }}
      onCancel={(event) => {
        if (locked) event.preventDefault();
      }}
      className={`m-auto ${wide ? "w-[min(880px,calc(100vw-32px))]" : "w-[min(420px,calc(100vw-32px))]"} rounded-xl border border-line bg-surface p-6 text-ink backdrop:bg-navy-deep/60`}
    >
      <h2 id={titleId} className="text-h4">
        {title}
      </h2>
      <div className="mt-2 text-sm text-muted">{children}</div>
      <form
        method="dialog"
        className="mt-5 flex flex-wrap justify-end gap-3"
        onSubmit={(event) => {
          // Told at once, not by the late `close` event: a caller that asks again in between would lose its question.
          if (locked || !ref.current?.open) return;
          event.preventDefault();
          ref.current.close();
          told.current = true;
          onClose();
        }}
      >
        {actions}
      </form>
    </dialog>
  );
}
