"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Dialog } from "@fastgo/ui";

/** A picture in a large dialog. The close button takes the focus. */
export function PictureDialog({
  src,
  alt,
  title,
  closeLabel,
  failedText,
  action,
  onClose,
}: {
  src: string;
  alt: string;
  title: ReactNode;
  closeLabel: string;
  failedText: string;
  /** Beside the close button. */
  action?: ReactNode;
  onClose: () => void;
}) {
  const [broken, setBroken] = useState(false);
  const actions = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    // After the dialog's own effect has opened it: the safe button takes the focus.
    actions.current
      ?.querySelector<HTMLButtonElement>('button[type="submit"]:last-of-type')
      ?.focus();
  }, []);

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={title}
      actions={
        <span ref={actions} className="flex flex-wrap justify-end gap-3">
          {action}
          <Button type="submit" autoFocus>
            {closeLabel}
          </Button>
        </span>
      }
    >
      {broken ? (
        <p role="alert">{failedText}</p>
      ) : (
        // A local object URL: there is nothing for next/image to optimise.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={alt}
          onError={() => setBroken(true)}
          className="mx-auto max-h-[70vh] max-w-full rounded-md bg-white object-contain"
        />
      )}
    </Dialog>
  );
}
