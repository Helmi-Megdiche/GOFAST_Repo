"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog } from "@fastgo/ui";
import type { ApiClient } from "@/lib/api";
import type { FleetError, FleetErrors, FleetFailure, FleetWrite } from "@/lib/fleet-write";
import { useSession } from "../session";
import { useHeldFocus } from "../use-step";

/** One write of a dialog: busy, the errors under the fields and for the whole dialog. A 401 asks the session to read again. */
export function useFleetWrite() {
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FleetErrors>({});
  const [problem, setProblem] = useState<FleetError | FleetFailure | null>(null);
  const sending = useRef(false);
  /** The list may no longer say what the server holds. */
  const stale = useRef(false);
  /** R202: an earlier send may have written. A creation is then locked (`locked` of the dialog): other values would create a second one. */
  const [unsure, setUnsure] = useState(false);

  async function run<T>(
    send: (client: ApiClient) => Promise<FleetWrite<T>>,
  ): Promise<{ item: T } | { failed: Exclude<FleetWrite<T>["status"], "ok"> } | null> {
    if (sending.current) return null;
    sending.current = true;
    setBusy(true);
    setErrors({});
    setProblem(null);
    const answer = await send(client);
    sending.current = false;
    setBusy(false);
    const lost = answer.status === "unsure" || answer.status === "unavailable";
    // A 403 and a "busy" say nothing about the send before.
    if (lost) setUnsure(true);
    else if (answer.status === "ok" || answer.status === "refused") setUnsure(false);
    if (answer.status === "ok") return { item: answer.item };
    if (answer.status === "unauthorized") reload();
    else if (answer.status === "refused") {
      setErrors(answer.errors);
      setProblem(answer.form);
      // A choice that is no longer free: the list behind is behind too.
      if (answer.form === "monthClosed" || answer.errors.expense_ids) stale.current = true;
    } else {
      setProblem(answer.status);
      if (lost || answer.status === "notFound") stale.current = true;
    }
    return { failed: answer.status };
  }
  const clear = () => {
    setErrors({});
    setProblem(null);
  };
  return { client, busy, errors, setErrors, problem, run, clear, stale, unsure };
}

/** What `backoffice.fleet.errors` says under a field. */
export function useFieldError(errors: FleetErrors) {
  const t = useTranslations("backoffice.fleet.errors");
  return (field: string) => {
    const error = errors[field];
    return error ? t(error) : undefined;
  };
}

/** A date typed in part reads as "" but is not an emptied field: it is refused and nothing is sent. */
export function incompleteDates(container: HTMLElement | null): FleetErrors {
  const found: FleetErrors = {};
  for (const input of container?.querySelectorAll<HTMLInputElement>('input[type="date"]') ?? [])
    if (input.validity.badInput) found[input.name] = "dateIncomplete";
  return found;
}

/**
 * The dialog of a form of the fleet. It is mounted while open. After a refusal the focus goes to the first field in error. The fields are
 * two columns where there is room.
 */
export function FormDialog({
  title,
  submit,
  sending,
  cancel,
  busy,
  locked = false,
  errors,
  problem,
  onSubmit,
  onClose,
  wide = true,
  children,
}: {
  title: string;
  submit: string;
  sending: string;
  cancel: string;
  busy: boolean;
  /** A creation whose answer was lost: its fields cannot change, it can only be sent again or left. */
  locked?: boolean;
  errors: FleetErrors;
  problem: FleetError | FleetFailure | null;
  /** `incomplete`: the dates typed in part. */
  onSubmit: (incomplete: FleetErrors) => void;
  onClose: () => void;
  wide?: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("backoffice.fleet.errors");
  const body = useRef<HTMLFieldSetElement>(null);
  const send = useId();
  useHeldFocus({ busy, locked }, send);
  // Of the two other failures one says that nothing was saved, the other does not say that the first send may have been.
  const said = locked && (problem === "unavailable" || problem === "busy") ? "unsure" : problem;
  useEffect(() => {
    if (Object.values(errors).some(Boolean))
      body.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);
  return (
    <Dialog
      open
      wide={wide}
      onClose={onClose}
      locked={busy}
      title={title}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={busy}>
            {cancel}
          </Button>
          <Button
            id={send}
            onClick={() => onSubmit(incompleteDates(body.current))}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? sending : submit}
          </Button>
        </>
      }
    >
      <fieldset
        ref={body}
        disabled={busy || locked}
        className="flex min-w-0 flex-col gap-4 py-1 text-start"
      >
        {children}
        {said ? <Alert tone="error">{t(said)}</Alert> : null}
      </fieldset>
    </Dialog>
  );
}
