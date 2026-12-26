"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Ltr, type BadgeTone, type ButtonVariant } from "@fastgo/ui";
import type { ParcelStatus } from "@fastgo/domain";
import type { ParcelMoveAnswer } from "@/lib/incidents";
import { removeOffer, type ActionAnswer } from "@/lib/parcels";
import { useSession } from "../session";

// BOR6: what the list, the parcel page and the offers of the dispatch screen share. One request per click; the server's message is never
// shown: every answer has a catalog text under `backoffice.parcels.outcome`.

export const STATUS_TONES: Readonly<Record<ParcelStatus, BadgeTone>> = {
  to_collect: "neutral",
  taken: "info",
  at_depot: "info",
  in_transit: "orange",
  delivery_failed: "danger",
  returning: "warning",
  handed_over: "success",
  returned: "success",
  lost: "danger",
  canceled: "neutral",
};

/** A key of `backoffice.parcels.outcome`. */
export type ParcelOutcome =
  | "received"
  | "recovered"
  | "toRecover"
  | "retried"
  | "returned"
  | "handedBack"
  | "found"
  | "weighed"
  | "lossDeclared"
  | "lossValidated"
  | "offerRemoved"
  | "agentValidated"
  | "requestOver"
  | "staleFrom"
  | "notReceivable"
  | "pickupOpen"
  | "notWeighable"
  | "deliveryRunning"
  | "notRetryable"
  | "notReturnable"
  | "attemptsExhausted"
  | "notReturning"
  | "notLost"
  | "notLostable"
  | "alreadyDeclared"
  | "alreadyValidated"
  | "notUnassignable"
  | "other"
  | "sameActor"
  | "forbidden"
  | "notFound"
  | "rejected"
  | "keyReused"
  | "unavailable";

const DONE: readonly ParcelOutcome[] = [
  "received",
  "recovered",
  "retried",
  "returned",
  "handedBack",
  "found",
  "weighed",
  "lossDeclared",
  "lossValidated",
  "offerRemoved",
  "agentValidated",
];
export const isDone = (outcome: ParcelOutcome): boolean => DONE.includes(outcome);

/** The outcome of an answer: `done` on success, else what refused. A 401 never gets here (`useSend` reloads the session). */
export function outcomeOf(
  answer: ActionAnswer | ParcelMoveAnswer,
  done: ParcelOutcome,
): ParcelOutcome {
  if (answer.status === "ok") return done;
  if (answer.status === "refused") return answer.reason;
  return answer.status === "unauthorized" ? "unavailable" : answer.status;
}

/** What the last action answered. The content below is read again, so the notice takes the focus. A new object is a new notice. */
export function Notice({ notice }: { notice: { outcome: ParcelOutcome } }) {
  const t = useTranslations("backoffice.parcels.outcome");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => ref.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [notice]);
  return (
    <div ref={ref} tabIndex={-1}>
      <Alert tone={isDone(notice.outcome) ? "success" : "warning"}>{t(notice.outcome)}</Alert>
    </div>
  );
}

/** One request at a time. A 401 asks the session to read again. */
export function useSend<A extends ActionAnswer | ParcelMoveAnswer>(run: () => Promise<A>) {
  const { reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const running = useRef(false);
  const start = async (): Promise<A | null> => {
    if (running.current) return null;
    running.current = true;
    setBusy(true);
    setUnavailable(false);
    const answer = await run();
    running.current = false;
    setBusy(false);
    if (answer.status === "unauthorized") {
      reload();
      return null;
    }
    setUnavailable(answer.status === "unavailable");
    return answer;
  };
  return { busy, unavailable, start };
}

/**
 * A confirm step, with an optional form in `children`. A lost or busy answer keeps it open, and the same button sends the same request
 * again; any other answer closes it and is shown on the screen. `ready` returns false to hold a form that is not complete.
 */
export function ActionDialog({
  title,
  submit,
  variant = "primary",
  done,
  ready,
  run,
  onClose,
  onDone,
  onUnavailable,
  children,
}: {
  title: ReactNode;
  submit: string;
  variant?: ButtonVariant;
  done: ParcelOutcome;
  ready?: () => boolean;
  run: () => Promise<ActionAnswer | ParcelMoveAnswer>;
  onClose: () => void;
  onDone: (outcome: ParcelOutcome) => void;
  onUnavailable?: () => void;
  children: ReactNode;
}) {
  const t = useTranslations("backoffice.parcels");
  const send = useSend(run);
  const click = async () => {
    if (ready && !ready()) return;
    const answer = await send.start();
    if (answer === null) return;
    if (answer.status === "unavailable") return onUnavailable?.();
    onClose();
    onDone(outcomeOf(answer, done));
  };
  return (
    <Dialog
      open
      onClose={onClose}
      locked={send.busy}
      title={title}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={send.busy}>
            {t("action.close")}
          </Button>
          <Button variant={variant} onClick={click} disabled={send.busy} aria-busy={send.busy}>
            {send.busy ? t("action.busy") : submit}
          </Button>
        </>
      }
    >
      {children}
      {send.unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}

/** The keys of the offer removals that have no final answer yet, by mission (R202, RV-39). Held by the screen, not by the dialog. */
export type OfferKeys = Map<string, string>;

/** DR08, #443: the confirm step that takes an unanswered offer back, pickup or delivery. */
export function RemoveOfferDialog({
  missionId,
  trackingNumber,
  keys,
  onClose,
  onDone,
}: {
  missionId: string;
  trackingNumber: string;
  keys: OfferKeys;
  onClose: () => void;
  onDone: (outcome: ParcelOutcome) => void;
}) {
  const t = useTranslations("backoffice.parcels.offerDialog");
  const { client } = useSession();
  const run = async () => {
    const key = keys.get(missionId) ?? crypto.randomUUID();
    keys.set(missionId, key);
    const answer = await removeOffer(client, key, missionId);
    // The key goes only on an answer that proves what the server did with it.
    if (answer.status === "ok" || answer.status === "refused") keys.delete(missionId);
    return answer;
  };
  return (
    <ActionDialog
      title={t.rich("title", { code: () => <Ltr mono>{trackingNumber}</Ltr> })}
      submit={t("submit")}
      variant="danger"
      done="offerRemoved"
      run={run}
      onClose={onClose}
      onDone={onDone}
    >
      <p>{t("text")}</p>
    </ActionDialog>
  );
}
