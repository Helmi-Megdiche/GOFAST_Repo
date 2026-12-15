"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Ltr, RadioCard } from "@fastgo/ui";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import {
  cancelChoices,
  cancelOrder,
  confirmOrder,
  type CancelChoice,
  type Refusal,
} from "@/lib/order-actions";
import type { OrderDetail } from "@/lib/orders";
import { Money } from "../format";
import { useSession } from "../session";

// 26c-2 BO-03 BO-04 DR05 DR06: the confirm step and the cancel step of the order screens. One request per click, the button busy while
// it runs. What the server answered is an `Outcome`: the screen shows it as text and reads the order again.

export type Outcome =
  | { kind: "confirmed" | "canceled" | "forbidden" | "notFound" | "rejected" }
  | { kind: "refused"; reason: Refusal };

/** The role of the signed-in person, null while the session is not read. */
export function useRole(): BackofficeRole | null {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return isBackofficeRole(role) ? role : null;
}

export function OutcomeNotice({ outcome }: { outcome: Outcome }) {
  const t = useTranslations("backoffice.orders.actions.outcome");
  const key = outcome.kind === "refused" ? outcome.reason : outcome.kind;
  const tone = outcome.kind === "confirmed" || outcome.kind === "canceled" ? "success" : "warning";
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
  done: "confirmed" | "canceled",
  onOutcome: (outcome: Outcome) => void,
  onBusy?: (busy: boolean) => void,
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
      switch (answer.status) {
        case "ok":
          return onOutcome({ kind: done });
        case "refused":
          return onOutcome({ kind: "refused", reason: answer.reason });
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
  const choice = choices.find((c) => c.fee === picked) ?? choices[0];
  const run = useRun(
    () =>
      choice
        ? cancelOrder(client, order.id, choice)
        : Promise.resolve({ status: "notFound" as const }),
    "canceled",
    (o) => {
      onClose();
      onOutcome(o);
    },
  );
  return (
    <Dialog
      open={open}
      onClose={onClose}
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
            description={t(`cancelDialog.${c.fee}Text`)}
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
