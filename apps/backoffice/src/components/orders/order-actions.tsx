"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Input, Ltr, RadioCard, Textarea } from "@fastgo/ui";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import {
  cancelChoices,
  cancelOrder,
  confirmOrder,
  rescheduleOrder,
  SLOT_REFUSALS,
  type SlotRefusal,
  type CancelChoice,
  type Refusal,
} from "@/lib/order-actions";
import { rescheduleProblems, rescheduleWindow, windowFault } from "@/lib/incidents";
import type { OrderDetail } from "@/lib/orders";
import { Money } from "../format";
import { useSession } from "../session";

// 26c-2 BO-03 BO-04 DR05 DR06: the confirm step and the cancel step of the order screens. One request per click, the button busy while
// it runs. What the server answered is an `Outcome`: the screen shows it as text and reads the order again.

export type Outcome =
  | { kind: "confirmed" | "canceled" | "rescheduled" | "forbidden" | "notFound" | "rejected" }
  | { kind: "refused"; reason: Exclude<Refusal, SlotRefusal | "deliverySlotOver"> };

const isSlotRefusal = (reason: string): reason is SlotRefusal | "deliverySlotOver" =>
  reason === "deliverySlotOver" || (SLOT_REFUSALS as readonly string[]).includes(reason);

/** The role of the signed-in person, null while the session is not read. */
export function useRole(): BackofficeRole | null {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return isBackofficeRole(role) ? role : null;
}

export function OutcomeNotice({ outcome }: { outcome: Outcome }) {
  const t = useTranslations("backoffice.orders.actions.outcome");
  const key = outcome.kind === "refused" ? outcome.reason : outcome.kind;
  const tone =
    outcome.kind === "confirmed" || outcome.kind === "canceled" || outcome.kind === "rescheduled"
      ? "success"
      : "warning";
  // After an action the list or the order is read again and its content unmounts: the focus would fall to the page. The notice takes it.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => ref.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [outcome]);
  return (
    <div ref={ref} tabIndex={-1}>
      <Alert tone={tone}>{t(key)}</Alert>
    </div>
  );
}

type Run = {
  /** The request, once. */
  busy: boolean;
  /** The last try did not reach the server: the dialog stays open and the same button tries again. */
  unavailable: boolean;
  start: () => void;
};

/** One request at a time. A 401 asks the session to read again (the guard sends the person to sign-in). */
function useRun(
  send: () => Promise<
    | { status: "ok" }
    | { status: "refused"; reason: Refusal }
    | { status: "forbidden" | "notFound" | "rejected" | "unauthorized" | "unavailable" }
  >,
  done: "confirmed" | "canceled" | "rescheduled",
  onOutcome: (outcome: Outcome) => void,
  onBusy?: (busy: boolean) => void,
  /** Returns true when the screen keeps the answer itself (a refusal shown in the dialog, which stays open). */
  keep?: (answer: Awaited<ReturnType<typeof send>>) => boolean,
): Run {
  const { reload } = useSession();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);
  const [unavailable, setUnavailable] = useState(false);
  const start = () => {
    if (busy) return;
    setBusy(true);
    setUnavailable(false);
    void send().then((answer) => {
      setBusy(false);
      if (keep?.(answer)) return;
      switch (answer.status) {
        case "ok":
          return onOutcome({ kind: done });
        case "refused":
          // The slot refusals are kept by the reschedule dialog (`keep`); they never reach here.
          return isSlotRefusal(answer.reason)
            ? onOutcome({ kind: "rejected" })
            : onOutcome({ kind: "refused", reason: answer.reason });
        case "forbidden":
        case "notFound":
        case "rejected":
          return onOutcome({ kind: answer.status });
        case "unauthorized":
          return reload();
        case "unavailable":
          return setUnavailable(true);
      }
    });
  };
  return { busy, unavailable, start };
}

/** "Confirm" for one order: a dialog, then POST /confirm. Closed by the parent (`onClose`) for every way out. */
export function ConfirmDialog({
  order,
  open,
  onClose,
  onOutcome,
  onBusy,
}: {
  order: { id: string; tracking_number: string };
  open: boolean;
  onClose: () => void;
  onOutcome: (outcome: Outcome) => void;
  /** Told while a request runs (A05 disables the other rows). */
  onBusy?: (busy: boolean) => void;
}) {
  const t = useTranslations("backoffice.orders.actions");
  const { client } = useSession();
  const run = useRun(
    () => confirmOrder(client, order.id),
    "confirmed",
    (o) => {
      onClose();
      onOutcome(o);
    },
    onBusy,
  );
  return (
    <Dialog
      open={open}
      onClose={onClose}
      locked={run.busy}
      title={t.rich("confirmDialog.title", { code: () => <Ltr mono>{order.tracking_number}</Ltr> })}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={run.busy}>
            {t("confirmDialog.keep")}
          </Button>
          <Button onClick={run.start} disabled={run.busy} aria-busy={run.busy}>
            {run.busy ? t("confirmDialog.busy") : t("confirmDialog.submit")}
          </Button>
        </>
      }
    >
      <p>{t("confirmDialog.text")}</p>
      {run.unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}

/** "Cancel" for the order on screen: the fee to record (free by default, or the fee of the order), then POST /cancel. */
export function CancelDialog({
  order,
  open,
  onClose,
  onOutcome,
}: {
  order: Pick<OrderDetail, "id" | "tracking_number" | "cancel_option">;
  open: boolean;
  onClose: () => void;
  onOutcome: (outcome: Outcome) => void;
}) {
  const t = useTranslations("backoffice.orders.actions");
  const { client } = useSession();
  const choices = cancelChoices(order.cancel_option);
  // `none` (free) is the default and is always first.
  const [picked, setPicked] = useState<CancelChoice["fee"]>("none");
  // The dialog stays mounted: a fee picked then dismissed must not come back checked on reopen.
  const close = () => {
    setPicked("none");
    onClose();
  };
  // The order can be read again under the open dialog (live): a picked fee that is no longer offered is not replaced by another one.
  const choice = choices.find((c) => c.fee === picked);
  // R505 T43: what a cancel leaves to pay for the failed pickups, apart from the cancellation fee. A missing value is unknown: no amount.
  const travel = order.cancel_option.travel_fees_millimes ?? 0;
  const mayHaveFee = order.cancel_option.option === "mayHaveFee";
  const run = useRun(
    () =>
      choice
        ? cancelOrder(client, order.id, choice)
        : Promise.resolve({ status: "notFound" as const }),
    "canceled",
    (o) => {
      close();
      onOutcome(o);
    },
  );
  return (
    <Dialog
      open={open}
      onClose={close}
      locked={run.busy}
      title={t.rich("cancelDialog.title", { code: () => <Ltr mono>{order.tracking_number}</Ltr> })}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={run.busy}>
            {t("cancelDialog.keep")}
          </Button>
          <Button
            variant="danger"
            onClick={run.start}
            disabled={run.busy || !choice}
            aria-busy={run.busy}
          >
            {run.busy ? t("cancelDialog.busy") : t("cancelDialog.submit")}
          </Button>
        </>
      }
    >
      <p>{t("cancelDialog.text")}</p>
      {travel > 0 ? (
        <p className="mt-3">
          {t.rich("cancelDialog.travelFees", { fee: () => <Money millimes={travel} /> })}
        </p>
      ) : null}
      <fieldset className="mt-3 flex flex-col gap-2 border-0 p-0">
        <legend className="sr-only">{t("cancelDialog.legend")}</legend>
        {choices.map((c) => (
          <RadioCard
            key={c.fee}
            name="cancel-fee"
            value={c.fee}
            checked={picked === c.fee}
            disabled={run.busy}
            onChange={() => setPicked(c.fee)}
            title={t(`cancelDialog.${c.fee}`)}
            description={t(
              mayHaveFee && c.fee === "none"
                ? "cancelDialog.noneTravelText"
                : `cancelDialog.${c.fee}Text`,
            )}
            end={c.fee === "applies" ? <Money millimes={c.millimes} /> : undefined}
          />
        ))}
      </fieldset>
      {run.unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}

/**
 * "New window" for a failed pickup: a date and two times in Tunis time, an optional reason, then POST /reschedule. The window rules are the
 * server's: its 422 stays in the dialog as text so the window can be changed. A cut or a busy answer keeps the dialog and the same body.
 */
export function RescheduleDialog({
  order,
  open,
  onClose,
  onOutcome,
}: {
  order: { id: string; tracking_number: string };
  open: boolean;
  onClose: () => void;
  onOutcome: (outcome: Outcome) => void;
}) {
  const t = useTranslations("backoffice.orders.actions");
  const { client } = useSession();
  const [date, setDate] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const [slotRefusal, setSlotRefusal] = useState<SlotRefusal | "deliverySlotOver" | null>(null);
  const slot = rescheduleWindow(date, start, end);
  const run = useRun(
    () =>
      slot
        ? rescheduleOrder(client, order.id, slot, reason)
        : Promise.resolve({ status: "rejected" as const }),
    "rescheduled",
    (o) => {
      onClose();
      onOutcome(o);
    },
    undefined,
    (answer) => {
      if (answer.status === "refused" && answer.reason !== "staleFrom") {
        const why = answer.reason;
        if (isSlotRefusal(why)) {
          setSlotRefusal(why);
          return true;
        }
      }
      return false;
    },
  );
  const submit = () => {
    setTried(true);
    // The two faults the screen can see are said before anything is sent.
    const fault = slot ? windowFault(slot, new Date()) : null;
    setSlotRefusal(fault);
    if (slot && !fault) run.start();
  };
  const problems = tried ? rescheduleProblems(date, start, end) : [];
  const incomplete = (field: "date" | "start" | "end") =>
    problems.includes(field) ? t("rescheduleDialog.incomplete") : undefined;
  const windowId = useId();
  const startBad = problems.includes("start") || slotRefusal !== null;
  const endBad = problems.includes("end") || slotRefusal !== null;
  // One message for the two times: the server's refusal of the window, or what is missing. Both inputs point at it.
  const windowError = slotRefusal
    ? t(`rescheduleDialog.${slotRefusal}`)
    : problems.includes("start") || problems.includes("end")
      ? t("rescheduleDialog.incomplete")
      : undefined;
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setSlotRefusal(null);
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      locked={run.busy}
      title={t.rich("rescheduleDialog.title", {
        code: () => <Ltr mono>{order.tracking_number}</Ltr>,
      })}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={run.busy}>
            {t("rescheduleDialog.keep")}
          </Button>
          <Button onClick={submit} disabled={run.busy} aria-busy={run.busy}>
            {run.busy ? t("rescheduleDialog.busy") : t("rescheduleDialog.submit")}
          </Button>
        </>
      }
    >
      <p>{t("rescheduleDialog.text")}</p>
      <div className="mt-3 flex flex-col gap-3">
        <Field label={t("rescheduleDialog.date")} error={incomplete("date")} required>
          <Input type="date" value={date} disabled={run.busy} onChange={edit(setDate)} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          {(
            [
              ["start", start, setStart, startBad],
              ["end", end, setEnd, endBad],
            ] as const
          ).map(([name, value, set, bad]) => (
            <div key={name} className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${windowId}-${name}`} className="text-xs font-medium text-ink">
                {t(`rescheduleDialog.${name}`)}
                <span aria-hidden="true" className="ms-0.5 text-danger">
                  *
                </span>
              </label>
              <Input
                id={`${windowId}-${name}`}
                type="time"
                required
                value={value}
                disabled={run.busy}
                aria-invalid={bad ? true : undefined}
                aria-describedby={bad && windowError ? `${windowId}-error` : undefined}
                onChange={edit(set)}
              />
            </div>
          ))}
        </div>
        {windowError ? (
          <p id={`${windowId}-error`} className="text-2xs font-medium text-danger">
            {windowError}
          </p>
        ) : null}
        <Field label={t("rescheduleDialog.reason")} hint={t("rescheduleDialog.reasonHint")}>
          <Textarea
            value={reason}
            maxLength={500}
            disabled={run.busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </div>
      {run.unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}
