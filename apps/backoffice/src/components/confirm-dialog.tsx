"use client";

import type { ReactNode } from "react";
import { Alert, Button, Dialog } from "@fastgo/ui";

/** The second step of an approval or a switch: what will happen, then one button. The focus starts on the safe one. */
export function ConfirmDialog({
  open,
  title,
  confirm,
  cancel,
  sending,
  busy,
  disabled = false,
  destructive = false,
  error,
  onConfirm,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  confirm: string;
  cancel: string;
  sending: string;
  busy: boolean;
  /** True while what the person must read before confirming is not on screen yet. */
  disabled?: boolean;
  /** The confirm removes or ends something: its button is outlined red, not the filled next action. */
  destructive?: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (open) onClose();
      }}
      locked={busy}
      title={title}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={busy}>
            {cancel}
          </Button>
          <Button
            variant={destructive ? "danger" : "primary"}
            onClick={onConfirm}
            disabled={busy || disabled}
            aria-busy={busy}
          >
            {busy ? sending : confirm}
          </Button>
        </>
      }
    >
      {open ? (
        <div className="flex flex-col gap-3 text-start">
          {children}
          {error ? <Alert tone="error">{error}</Alert> : null}
        </div>
      ) : null}
    </Dialog>
  );
}
