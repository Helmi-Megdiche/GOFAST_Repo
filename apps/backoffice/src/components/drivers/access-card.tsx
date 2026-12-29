"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Textarea } from "@fastgo/ui";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { closeAccess, closeUnreachableAccess, reopenAccess, type CloseReason } from "@/lib/drivers";
import { canOpen, pathOf } from "@/lib/nav";
import { useSession } from "../session";

type Outcome =
  | { kind: "refused"; reasons: CloseReason[] }
  | { kind: "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" }
  | null;

/** Where each thing that holds a driver is dealt with: a link only for a role that can open the page. */
const PLACES = {
  openMission: { slug: "dispatch", link: "dispatch" },
  parcelsHeld: { slug: "colis", link: "parcels" },
  openCashSession: { slug: "caisses", link: "cash" },
} as const;

/**
 * ZB3, BO-11, DR19: closes the access of a driver who has left, or reopens it. Closing asks for a confirmation in the page (as the revoke of
 * a phone does). Both calls replay by state, so "try again" is safe after a lost answer.
 */
export function AccessCard({
  driverId,
  closed,
  onDone,
  onActivity,
}: {
  driverId: string;
  closed: boolean;
  onDone: (what: "closed" | "reopened" | "givenUp") => void;
  /** Any new action clears the notice of the previous one. */
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.access");
  const { client, reload: reloadSession } = useSession();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  // WA5: offered only once a closing was refused for open work, and kept while the confirmation is cancelled.
  const [offered, setOffered] = useState(false);
  const [givingUp, setGivingUp] = useState(false);
  const sending = useRef(false);
  // Cancel or Escape closes the confirmation: the focus goes back to the button that opened it.
  const refocus = useRef(false);
  const opener = `close-access-${driverId}`;
  useEffect(() => {
    if (!confirming && refocus.current) {
      refocus.current = false;
      document.getElementById(opener)?.focus();
    }
  }, [confirming, opener]);
  const cancel = () => {
    refocus.current = true;
    setOutcome(null);
    setConfirming(false);
  };

  const send = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setOutcome(null);
    onActivity();
    const answer = await (closed ? reopenAccess : closeAccess)(client, driverId);
    sending.current = false;
    setBusy(false);
    switch (answer.status) {
      case "ok":
        onDone(closed ? "reopened" : "closed");
        return;
      case "unauthorized":
        reloadSession();
        return;
      case "refused":
        setConfirming(false);
        setOffered(true);
        setOutcome({ kind: "refused", reasons: answer.reasons });
        return;
      default:
        setOutcome({ kind: answer.status });
    }
  };

  return (
    <Card as="section" aria-labelledby="access-title" className="flex flex-col gap-3">
      <h2 id="access-title" className="text-h4">
        {t("title")}
      </h2>
      <p className="text-sm">{closed ? t("closedText") : t("openText")}</p>
      {givingUp ? null : closed ? (
        <Button size="sm" className="self-start" disabled={busy} onClick={() => void send()}>
          {busy ? t("reopening") : t("reopen")}
        </Button>
      ) : confirming ? (
        <div
          role="group"
          aria-labelledby="close-access-confirm"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) cancel();
          }}
          className="flex flex-col gap-3 rounded-lg bg-warning-light p-3 text-sm text-alert-warning"
        >
          <p id="close-access-confirm" className="font-semibold">
            {t("confirmTitle")}
          </p>
          <p>{t("confirmText")}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" autoFocus variant="secondary" disabled={busy} onClick={cancel}>
              {t("cancel")}
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void send()}>
              {busy ? t("closing") : t("confirm")}
            </Button>
          </div>
        </div>
      ) : (
        <Button
          id={opener}
          size="sm"
          variant="danger"
          className="self-start"
          onClick={() => {
            setOutcome(null);
            onActivity();
            setConfirming(true);
          }}
        >
          {t("close")}
        </Button>
      )}
      {outcome?.kind === "refused" ? (
        <Refusals reasons={outcome.reasons} />
      ) : outcome ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t(`errors.${outcome.kind}`)}
            {outcome.kind === "busy" ||
            outcome.kind === "unavailable" ||
            outcome.kind === "unsure" ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void send()}>
                {t("errors.retry")}
              </Button>
            ) : null}
          </span>
        </Alert>
      ) : null}
      {!closed && offered && !confirming ? (
        <GiveUp
          driverId={driverId}
          open={givingUp}
          onOpen={() => {
            onActivity();
            setGivingUp(true);
          }}
          onClose={() => setGivingUp(false)}
          onDone={() => onDone("givenUp")}
        />
      ) : null}
    </Card>
  );
}

/**
 * WA5, DR19: the second way, for a driver GOFAST cannot reach any more. The confirmation says what happens and asks for the reason. It replays
 * by state: a lost answer keeps the reason typed, and the same button sends the same call again, never the ordinary close.
 */
function GiveUp({
  driverId,
  open,
  onOpen,
  onClose,
  onDone,
}: {
  driverId: string;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.access");
  const { client, reload: reloadSession } = useSession();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState(false);
  const [failure, setFailure] = useState<
    "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" | "workChanged" | "invalid" | null
  >(null);
  const sending = useRef(false);
  const refocus = useRef(false);
  const opener = `give-up-${driverId}`;
  useEffect(() => {
    if (!open && refocus.current) {
      refocus.current = false;
      document.getElementById(opener)?.focus();
    }
  }, [open, opener]);
  const cancel = () => {
    refocus.current = true;
    setFailure(null);
    setMissing(false);
    onClose();
  };
  const send = async () => {
    if (sending.current) return;
    if (reason.trim() === "") return setMissing(true);
    sending.current = true;
    setBusy(true);
    setMissing(false);
    setFailure(null);
    const answer = await closeUnreachableAccess(client, driverId, reason);
    sending.current = false;
    setBusy(false);
    if (answer.status === "ok") onDone();
    else if (answer.status === "unauthorized") reloadSession();
    else setFailure(answer.status);
  };

  if (!open)
    return (
      <div className="flex flex-col items-start gap-2 border-t border-line pt-3">
        <h3 className="text-sm font-semibold">{t("unreachableTitle")}</h3>
        <p className="text-sm text-muted">{t("unreachableText")}</p>
        <Button id={opener} size="sm" variant="danger" onClick={onOpen}>
          {t("unreachableOpen")}
        </Button>
      </div>
    );
  return (
    <div
      role="group"
      aria-labelledby="give-up-confirm"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) cancel();
      }}
      className="flex flex-col gap-3 rounded-lg border border-line p-3 text-sm"
    >
      <p id="give-up-confirm" className="font-semibold">
        {t("giveUpTitle")}
      </p>
      <ul className="flex list-disc flex-col gap-1 rounded-lg bg-warning-light py-2 ps-7 pe-3 text-alert-warning">
        <li>{t("giveUpMissions")}</li>
        <li>{t("giveUpParcels")}</li>
        <li>{t("giveUpCash")}</li>
        <li>{t("giveUpAccess")}</li>
      </ul>
      <Field
        label={t("giveUpReason")}
        hint={t("giveUpReasonHint")}
        error={missing ? t("giveUpReasonMissing") : undefined}
        required
      >
        <Textarea
          rows={3}
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {failure ? <Alert tone="error">{t(`errors.${failure}`)}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" autoFocus variant="secondary" disabled={busy} onClick={cancel}>
          {t("cancel")}
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          aria-busy={busy}
          onClick={() => void send()}
        >
          {busy ? t("closing") : t("confirm")}
        </Button>
      </div>
    </div>
  );
}

/** Everything that still holds the driver, one line each. */
function Refusals({ reasons }: { reasons: CloseReason[] }) {
  const t = useTranslations("backoffice.drivers.detail.access");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const line = (reason: CloseReason) => {
    const { slug, link } = PLACES[reason];
    return (
      <>
        {t(`refused.${reason}`)}{" "}
        {role !== null && isBackofficeRole(role) && canOpen(role as BackofficeRole, slug) ? (
          <Link href={pathOf(slug)} className="font-semibold whitespace-nowrap underline">
            {t(`links.${link}`)}
          </Link>
        ) : null}
      </>
    );
  };
  return (
    <Alert tone="error">
      {reasons.length === 1 ? (
        <span>{line(reasons[0]!)}</span>
      ) : (
        <ul className="flex list-disc flex-col gap-1 ps-4">
          {reasons.map((reason) => (
            <li key={reason}>{line(reason)}</li>
          ))}
        </ul>
      )}
    </Alert>
  );
}
