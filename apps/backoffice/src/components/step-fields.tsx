"use client";

import type { ReactNode } from "react";
import { cn } from "@fastgo/ui";
import { useHeldFocus } from "./use-step";

/**
 * R202: the fields of a creation. They are locked while it is sent, and as long as an earlier send may have created it (`unsure`): other
 * values would take a new key, and create a second one. The buttons that send again and leave stay outside.
 */
export function StepFields({
  step: { busy, unsure },
  send,
  className,
  children,
}: {
  step: { busy: boolean; unsure: boolean };
  /** The id of the button that sends. */
  send: string;
  className?: string;
  children: ReactNode;
}) {
  useHeldFocus({ busy, locked: unsure }, send);
  return (
    <fieldset disabled={busy || unsure} className={cn("m-0 min-w-0 border-0 p-0", className)}>
      {children}
    </fieldset>
  );
}
