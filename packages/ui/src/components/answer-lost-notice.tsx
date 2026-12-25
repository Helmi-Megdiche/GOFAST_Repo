"use client";

import { useEffect, useState } from "react";
import { onAnswerLost } from "../lib/answer-lost";
import { Alert } from "./alert";
import { Button } from "./button";
import { Dialog } from "./dialog";

/**
 * R202 GH-438: says that a write was already received and its answer lost. Mounted once per app. A write often runs in an open modal
 * `<dialog>`, which leaves everything outside it inert: the notice is a modal of its own on top of it, and closing it gives the focus back.
 */
export function AnswerLostNotice({
  title,
  body,
  reload,
  close,
}: {
  title: string;
  body: string;
  reload: string;
  close: string;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => onAnswerLost(() => setOpen(true)), []);
  if (!open) return null;
  return (
    <Dialog
      open
      onClose={() => setOpen(false)}
      title={title}
      actions={
        <>
          <Button type="submit" variant="ghost">
            {close}
          </Button>
          <Button onClick={() => window.location.reload()}>{reload}</Button>
        </>
      }
    >
      <Alert tone="warning" role="alert">
        {body}
      </Alert>
    </Dialog>
  );
}
