"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog } from "@fastgo/ui";
import type { ApiClient } from "@/lib/api";
import type { FleetError, FleetErrors, FleetFailure, FleetWrite } from "@/lib/fleet-write";
import { useSession } from "../session";

/** One write of a dialog: busy, the errors under the fields and for the whole dialog. A 401 asks the session to read again. */
export function useFleetWrite() {
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FleetErrors>({});
  const [problem, setProblem] = useState<FleetError | FleetFailure | null>(null);
  const sending = useRef(false);
  /** The list may no longer say what the server holds. */
  const stale = useRef(false);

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
    if (answer.status === "ok") return { item: answer.item };
    if (answer.status === "unauthorized") reload();
    else if (answer.status === "refused") {
      setErrors(answer.errors);
      setProblem(answer.form);
      // A choice that is no longer free: the list behind is behind too.
      if (answer.form === "monthClosed" || answer.errors.expense_ids) stale.current = true;
    } else {
      setProblem(answer.status);
      if (answer.status === "unsure" || answer.status === "notFound") stale.current = true;
    }
    return { failed: answer.status };
  }
  const clear = () => {
    setErrors({});
    setProblem(null);
  };
  return { client, busy, errors, setErrors, problem, run, clear, stale };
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
            onClick={() => onSubmit(incompleteDates(body.current))}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? sending : submit}
          </Button>
        </>
      }
    >
      <fieldset ref={body} disabled={busy} className="flex min-w-0 flex-col gap-4 py-1 text-start">
        {children}
        {problem ? <Alert tone="error">{t(problem)}</Alert> : null}
      </fieldset>
    </Dialog>
  );
}
