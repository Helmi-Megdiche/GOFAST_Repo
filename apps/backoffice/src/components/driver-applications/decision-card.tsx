"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Dialog, Field, Input, KeyValue, Textarea } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import { Link, useRouter } from "@/i18n/navigation";
import {
  acceptApplication,
  acceptBody,
  reasonOf,
  refuseApplication,
  type Application,
  type DecisionAnswer,
} from "@/lib/driver-applications";
import { DateTime, Name } from "../format";
import { useSession } from "../session";

/** What a write leaves to say once the application is read again. */
export type DecisionNotice = "refused" | "alreadyDecided";
/** The dialog is closed: read the application again, with what to say (null: nothing). */
export type Reread = (notice: DecisionNotice | null) => void;

type Step = "accept" | "refuse";
type Refused = Exclude<
  DecisionAnswer,
  { status: "ok" | "unauthorized" | "alreadyDecided" | "notFound" }
>;

/** Who decided, when and why; or, for the roles that may (DR19 "G"), the two decisions. The API checks the role again. */
export function DecisionCard({
  application,
  canDecide,
  onReread,
  className,
}: {
  application: Application;
  canDecide: boolean;
  onReread: Reread;
  className?: string;
}) {
  const t = useTranslations("backoffice.drivers.applications.decision");
  return (
    <Card
      as="section"
      aria-labelledby="decision-title"
      data-testid="decision"
      className={`flex flex-col gap-3 ${className ?? ""}`}
    >
      <h2 id="decision-title" className="text-h4">
        {t("title")}
      </h2>
      {application.status === "received" ? (
        <Open application={application} canDecide={canDecide} onReread={onReread} />
      ) : (
        <Decided application={application} />
      )}
    </Card>
  );
}

function Decided({ application }: { application: Application }) {
  const t = useTranslations("backoffice.drivers.applications.decision");
  return (
    <>
      <KeyValue
        items={[
          ...(application.decided_by
            ? [{ term: t("by"), value: <Name>{application.decided_by.name}</Name> }]
            : []),
          ...(application.decided_at
            ? [{ term: t("on"), value: <DateTime value={application.decided_at} /> }]
            : []),
        ]}
      />
      {application.refusal_reason ? (
        <div className="flex flex-col gap-1 border-t border-line pt-3">
          <h3 className="text-sm text-muted">{t("reason")}</h3>
          <p dir="auto" className="text-start text-sm break-words whitespace-pre-line">
            {application.refusal_reason}
          </p>
          <p className="text-xs text-muted">{t("internal")}</p>
        </div>
      ) : null}
      {application.status === "accepted" && application.driver_id ? (
        <Button
          as={Link}
          variant="secondary"
          href={`/livreurs/${application.driver_id}`}
          className="self-start"
        >
          {t("openDriver")}
        </Button>
      ) : null}
    </>
  );
}

function Open({
  application,
  canDecide,
  onReread,
}: {
  application: Application;
  canDecide: boolean;
  onReread: Reread;
}) {
  const t = useTranslations("backoffice.drivers.applications.decision");
  // The dialog stays when the role changes under it: the API's refusal is then said in it.
  const [step, setStep] = useState<Step | null>(null);
  return (
    <>
      <p className="text-sm text-muted">{t(canDecide ? "intro" : "viewOnly")}</p>
      {canDecide ? (
        <div className="flex flex-wrap gap-3">
          <Button onClick={() => setStep("accept")}>{t("accept")}</Button>
          <Button variant="danger" onClick={() => setStep("refuse")}>
            {t("refuse")}
          </Button>
        </div>
      ) : null}
      {step === "accept" ? (
        <AcceptDialog application={application} onClose={() => setStep(null)} onReread={onReread} />
      ) : null}
      {step === "refuse" ? (
        <RefuseDialog application={application} onClose={() => setStep(null)} onReread={onReread} />
      ) : null}
    </>
  );
}

/** What both dialogs do with the answer of their write. */
function useDecision(step: Step, onClose: () => void, onReread: Reread) {
  const t = useTranslations(`backoffice.drivers.applications.${step}.errors`);
  const { reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  const sending = useRef(false);
  // The answer was lost: the application may have changed, so closing reads it again.
  const stale = useRef(false);
  const close = () => {
    onClose();
    if (stale.current) onReread(null);
  };
  /** Resolves with the application on success; otherwise null, the refusal shown or the dialog gone. */
  async function send(write: () => Promise<DecisionAnswer>): Promise<Application | null> {
    if (sending.current) return null;
    sending.current = true;
    setBusy(true);
    setRefused(null);
    const answer = await write();
    // A success stays busy until the page moves on: nothing can be sent twice.
    if (answer.status === "ok") return answer.item;
    sending.current = false;
    setBusy(false);
    if (answer.status === "unauthorized") reload();
    else if (answer.status === "alreadyDecided" || answer.status === "notFound") {
      onClose();
      onReread(answer.status === "alreadyDecided" ? "alreadyDecided" : null);
    } else {
      if (answer.status === "unsure") stale.current = true;
      setRefused(answer);
    }
    return null;
  }
  // phoneTaken is said on the phone field.
  const message =
    refused === null || refused.status === "phoneTaken"
      ? null
      : refused.status === "invalid"
        ? refused.fields.includes("phone")
          ? null
          : t("form")
        : refused.status === "tooMany"
          ? t("tooMany", { minutes: Math.ceil(refused.seconds / 60) })
          : t(refused.status);
  return { busy, refused, message, send, close, clear: () => setRefused(null) };
}

function AcceptDialog({
  application,
  onClose,
  onReread,
}: {
  application: Application;
  onClose: () => void;
  onReread: Reread;
}) {
  const t = useTranslations("backoffice.drivers.applications.accept");
  const router = useRouter();
  const { client } = useSession();
  const decision = useDecision("accept", onClose, onReread);
  const [phone, setPhone] = useState(formatPhone(application.phone) || application.phone);
  const [badNumber, setBadNumber] = useState(false);

  async function submit() {
    const body = acceptBody(application.phone, phone);
    setBadNumber(body === null);
    if (body === null) return decision.clear();
    const done = await decision.send(() => acceptApplication(client, application.id, body));
    if (!done) return;
    if (done.driver_id) router.push(`/livreurs/${done.driver_id}`);
    else {
      onClose();
      onReread(null);
    }
  }

  const phoneError = badNumber
    ? t("phoneInvalid")
    : decision.refused?.status === "phoneTaken"
      ? t("phoneTaken")
      : decision.refused?.status === "invalid" && decision.refused.fields.includes("phone")
        ? t("phoneRefused")
        : undefined;
  return (
    <Dialog
      open
      onClose={decision.close}
      locked={decision.busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={decision.busy}>
            {t("cancel")}
          </Button>
          <Button onClick={() => void submit()} disabled={decision.busy} aria-busy={decision.busy}>
            {decision.busy ? t("sending") : t("submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-start">
        <p>{t("text")}</p>
        <Field label={t("phone")} hint={t("phoneHint")} required error={phoneError}>
          <Input
            type="tel"
            dir="ltr"
            autoComplete="off"
            value={phone}
            disabled={decision.busy}
            onChange={(e) => {
              setPhone(e.target.value);
              setBadNumber(false);
              decision.clear();
            }}
          />
        </Field>
        {decision.message ? <Alert tone="error">{decision.message}</Alert> : null}
      </div>
    </Dialog>
  );
}

function RefuseDialog({
  application,
  onClose,
  onReread,
}: {
  application: Application;
  onClose: () => void;
  onReread: Reread;
}) {
  const t = useTranslations("backoffice.drivers.applications.refuse");
  const { client } = useSession();
  const decision = useDecision("refuse", onClose, onReread);
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);

  async function submit() {
    const text = reasonOf(reason);
    setMissing(text === null);
    if (text === null) return;
    const done = await decision.send(() => refuseApplication(client, application.id, text));
    if (!done) return;
    onClose();
    onReread("refused");
  }

  return (
    <Dialog
      open
      onClose={decision.close}
      locked={decision.busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={decision.busy}>
            {t("cancel")}
          </Button>
          <Button
            variant="danger"
            onClick={() => void submit()}
            disabled={decision.busy}
            aria-busy={decision.busy}
          >
            {decision.busy ? t("sending") : t("submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-start">
        <p>{t("text")}</p>
        <Field
          label={t("reason")}
          hint={t("reasonHint")}
          required
          error={missing ? t("reasonMissing") : undefined}
        >
          <Textarea
            dir="auto"
            maxLength={500}
            value={reason}
            disabled={decision.busy}
            onChange={(e) => {
              setReason(e.target.value);
              setMissing(false);
              decision.clear();
            }}
          />
        </Field>
        {decision.message ? <Alert tone="error">{decision.message}</Alert> : null}
      </div>
    </Dialog>
  );
}
