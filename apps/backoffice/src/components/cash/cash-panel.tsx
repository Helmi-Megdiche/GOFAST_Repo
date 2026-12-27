"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { parseMillimes, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Card, Field, KeyValue, RadioCard, Textarea, Input } from "@fastgo/ui";
import {
  answerOverdue,
  canCount,
  canResolve,
  countCashSession,
  createAttemptKeys,
  gapOf,
  resolveCashGap,
  type CashDecision,
  type CashSession,
  type CashStepAnswer,
} from "@/lib/cash";
import { DateTime, Money, Name } from "../format";
import { useSession } from "../session";
import { WithoutDriverMark } from "./cash-status";

type Props = {
  session: CashSession;
  role: BackofficeRole;
  /** `user_id` of GET /v1/me, compared with who counted (R705). */
  personId: string;
  /** The clock of the screen: the driver's delay is read against it. */
  now: number;
  /** Why the last decision was refused, when the driver answered meanwhile. */
  staleMessage: string | null;
  onDriverAnswered: (message: string) => void;
  onClose: () => void;
  onDone: (kind: "resolve" | "count") => void;
};

/** Rich-text tag `<bdi>…</bdi>`: the name isolated from the sentence direction. */
const isolate = (chunks: ReactNode) => <Name>{chunks}</Name>;

const Amount = ({ millimes }: { millimes: number }) => <Money millimes={millimes} />;

/**
 * The side panel of A22: the breakdown of one session (freight, COD, expected, counted by, gap) and, for the roles the contract allows,
 * the step to take: the count for the cashier (DR28), the decision on a gap for the accountant and management (DR29). The expected
 * amount is read only (R705): the count form never sends it.
 */
export function CashPanel({
  session,
  role,
  personId,
  now,
  staleMessage,
  onDriverAnswered,
  onClose,
  onDone,
}: Props) {
  const t = useTranslations("backoffice.cash.panel");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const gap = session.gap_millimes;
  const items = [
    { term: t("freight"), value: <Amount millimes={session.expected.freight_millimes} /> },
    { term: t("cod"), value: <Amount millimes={session.expected.cod_millimes} /> },
    {
      term: <b className="text-ink">{t("expected")}</b>,
      value: <Amount millimes={session.expected.total_millimes} />,
    },
    ...(session.declared_millimes !== null
      ? [
          {
            // WA5: a 0 declared by staff, so the cashier knows why.
            term: session.declared_by
              ? t.rich("declaredFor", { name: session.declared_by.name, bdi: isolate })
              : t("declared"),
            value: <Amount millimes={session.declared_millimes} />,
          },
        ]
      : []),
    ...(session.counted_millimes !== null
      ? [
          {
            term: session.counted_by
              ? t.rich("countedBy", { name: session.counted_by.name, bdi: isolate })
              : t("counted"),
            value: <Amount millimes={session.counted_millimes} />,
          },
        ]
      : []),
    ...(gap !== null
      ? [
          {
            term: <span className={gap === 0 ? undefined : "text-danger"}>{t("gap")}</span>,
            value: (
              <span className={gap === 0 ? undefined : "text-danger"}>
                <Amount millimes={gap} />
              </span>
            ),
          },
        ]
      : []),
  ];
  return (
    <Card as="aside" aria-labelledby={`cash-${session.id}`} className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <h2
          id={`cash-${session.id}`}
          ref={heading}
          tabIndex={-1}
          className="text-h4 outline-offset-4"
        >
          {t.rich("title", { name: session.driver.name, bdi: isolate })}
        </h2>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t("close")}
        </Button>
      </div>
      <KeyValue items={items} />
      {session.count_reason ? (
        <p className="text-sm">
          <span className="text-muted">
            {t.rich("labelled", { label: t("countReason"), value: () => session.count_reason })}
          </span>
        </p>
      ) : null}
      {/* In the order things happened: a late answer comes after the decision taken without the driver (GH-466). */}
      {session.settled_without_driver ? null : <DriverAnswer session={session} />}
      <Waiting session={session} now={now} />
      <Decisions session={session} />
      {session.settled_without_driver ? <DriverAnswer session={session} /> : null}
      <Receipts session={session} />
      <Ceilings session={session} />
      {canCount(role, session) ? (
        <CountForm session={session} onDone={() => onDone("count")} />
      ) : null}
      {staleMessage ? <Alert tone="warning">{staleMessage}</Alert> : null}
      {canResolve(role, session, personId, now) ? (
        <ResolveForm
          session={session}
          role={role}
          onDone={() => onDone("resolve")}
          onDriverAnswered={onDriverAnswered}
        />
      ) : null}
    </Card>
  );
}

/**
 * What the driver answered to the count: agree or not, when, and why (R702). On a gap settled without them the answer came too late to
 * change anything and says so (GH-466).
 */
function DriverAnswer({ session }: { session: CashSession }) {
  const t = useTranslations("backoffice.cash.panel");
  const at = session.driver_confirmed_at;
  const reason = session.driver_reason ? (
    <p className="text-muted">
      {t.rich("labelled", {
        label: t("driverReason"),
        value: () => <bdi>{session.driver_reason}</bdi>,
      })}
    </p>
  ) : null;
  if (at === null) return reason ? <div className="text-sm">{reason}</div> : null;
  const title = session.settled_without_driver ? t("lateAnswerTitle") : t("answerTitle");
  return (
    <section aria-labelledby={`answer-${session.id}`} className="flex flex-col gap-0.5 text-sm">
      <h3 id={`answer-${session.id}`} className="font-medium">
        {title}
      </h3>
      <p>
        {session.driver_agreed ? t("agreed") : t("disagreed")}
        {" · "}
        <DateTime value={at} />
      </p>
      {reason}
    </section>
  );
}

/** A counted gap the driver has not answered: until when they may, then that they did not (GH-466). Nothing in any other case. */
function Waiting({ session, now }: { session: CashSession; now: number }) {
  const t = useTranslations("backoffice.cash.panel");
  const { counted_at: counted, driver_answer_due_at: due } = session;
  if (session.status !== "counted" || due === null) return null;
  if (answerOverdue(session, now) && counted !== null)
    return (
      <Alert tone="warning">
        {t.rich("unanswered", { when: () => <DateTime value={counted} /> })}
      </Alert>
    );
  return (
    <p className="text-sm text-muted">
      {t.rich("answerDue", { when: () => <DateTime value={due} /> })}
    </p>
  );
}

/** The two receipts issued when the driver answers the count (D8, R702, T27): number, whose, time. Nothing when none is issued yet. */
function Receipts({ session }: { session: CashSession }) {
  const t = useTranslations("backoffice.cash.panel");
  if (session.receipts.length === 0) return null;
  return (
    <section aria-labelledby={`receipts-${session.id}`} className="flex flex-col gap-1 text-sm">
      <h3 id={`receipts-${session.id}`} className="font-medium">
        {t("receiptsTitle")}
      </h3>
      <ul className="flex flex-col gap-1">
        {session.receipts.map((receipt) => (
          <li key={receipt.number}>
            {t.rich("labelled", {
              label: receipt.party === "driver" ? t("receiptDriver") : t("receiptCashier"),
              value: () => (
                <>
                  <bdi dir="ltr">{receipt.number}</bdi> <DateTime value={receipt.issued_at} />
                </>
              ),
            })}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The cash held against the ceiling of each segment, for an open session only (R304, R701). `reached`: no new cash mission. */
function Ceilings({ session }: { session: CashSession }) {
  const t = useTranslations("backoffice.cash.panel");
  const { ceilings } = session;
  if (!ceilings) return null;
  const segments = [
    { key: "b2b", label: t("segmentB2b"), state: ceilings.b2b },
    { key: "b2c", label: t("segmentB2c"), state: ceilings.b2c },
  ] as const;
  const stateLabel = {
    ok: t("stateOk"),
    warn: t("stateWarn"),
    reached: t("stateReached"),
  } as const;
  const tone = { ok: "text-muted", warn: "text-warning", reached: "text-danger" } as const;
  return (
    <section aria-labelledby={`ceilings-${session.id}`} className="flex flex-col gap-1 text-sm">
      <h3 id={`ceilings-${session.id}`} className="font-medium">
        {t("ceilingsTitle")}
      </h3>
      <ul className="flex flex-col gap-1">
        {segments.map(({ key, label, state }) => (
          <li key={key} data-state={state.state}>
            {t.rich("labelled", {
              label,
              value: () => (
                <>
                  <Amount millimes={state.held_millimes} />
                  {" / "}
                  <Amount millimes={state.ceiling_millimes} />
                </>
              ),
            })}{" "}
            <span className={tone[state.state]}>{stateLabel[state.state]}</span>
          </li>
        ))}
      </ul>
      {segments.some(({ state }) => state.state === "reached") ? (
        <p role="status" className="text-danger">
          {t("ceilingReached")}
        </p>
      ) : null}
    </section>
  );
}

/** What was already decided on the gap: the accountant's escalation (R704) and the final decision. */
function Decisions({ session }: { session: CashSession }) {
  const t = useTranslations("backoffice.cash.panel");
  const line = (at: string, label: ReactNode, reason: string, key: string) => (
    <p key={key} className="text-sm">
      <span className="font-medium">{label}</span> <DateTime value={at} />
      <br />
      <span className="text-muted">{t.rich("reason", { reason, bdi: isolate })}</span>
    </p>
  );
  return (
    <>
      {session.settled_without_driver ? (
        <div>
          <WithoutDriverMark session={session} />
        </div>
      ) : null}
      {session.escalation
        ? line(
            session.escalation.at,
            t.rich("escalatedBy", { name: session.escalation.by.name, bdi: isolate }),
            session.escalation.reason,
            "escalation",
          )
        : null}
      {session.resolution
        ? line(
            session.resolution.at,
            session.resolution.decision === "justified"
              ? t.rich("resolvedJustified", { name: session.resolution.by.name, bdi: isolate })
              : t.rich("resolvedUnjustified", { name: session.resolution.by.name, bdi: isolate }),
            session.resolution.reason,
            "resolution",
          )
        : null}
    </>
  );
}

/** Runs a step and shows what came of it: a refusal says why in the person's language, never with the server's text. */
function useStep(onOk: () => void, onDriverAnswered?: (message: string) => void) {
  const t = useTranslations("backoffice.cash.errors");
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keys = useRef(createAttemptKeys());
  async function run(fingerprint: string, send: (key: string) => Promise<CashStepAnswer>) {
    setBusy(true);
    setError(null);
    const answer = await send(keys.current.forAttempt(fingerprint));
    setBusy(false);
    if (answer.status === "ok") {
      keys.current.done();
      onOk();
    } else if (answer.status === "unauthorized") {
      reload();
    } else if (answer.status === "refused") {
      // A refusal ends the attempt, a cut does not (the retry keeps its key). Busy (409) is
      // "nothing was written, resend the same request": it keeps its key too (errors.yaml).
      if (answer.refusal !== "busy") keys.current.done();
      // The answer is on the session now: the screen reads it again and keeps the message.
      if (answer.refusal === "driverAnswered" && onDriverAnswered)
        onDriverAnswered(t(answer.refusal));
      else setError(t(answer.refusal));
    } else setError(t("unavailable"));
  }
  return { client, busy, error, run };
}

function ResolveForm({
  session,
  role,
  onDone,
  onDriverAnswered,
}: {
  session: CashSession;
  role: BackofficeRole;
  onDone: () => void;
  onDriverAnswered: (message: string) => void;
}) {
  const t = useTranslations("backoffice.cash.resolve");
  const { client, busy, error, run } = useStep(onDone, onDriverAnswered);
  // Only a `counted` session is settled without the driver (GH-466); the server checks the delay again.
  const withoutDriver = session.status === "counted";
  const [decision, setDecision] = useState<CashDecision>("justified");
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = reason.trim();
    if (text === "") {
      setMissing(true);
      return;
    }
    setMissing(false);
    const body = {
      decision,
      reason: text,
      ...(withoutDriver ? { without_driver_answer: true as const } : {}),
    };
    void run(JSON.stringify(body), (key) => resolveCashGap(client, session.id, body, key));
  };
  const label =
    decision === "justified"
      ? t("submit")
      : role === "accountant"
        ? t("submitEscalate")
        : t("submitUnjustified");
  return (
    <form
      onSubmit={submit}
      noValidate
      aria-labelledby={withoutDriver ? `without-${session.id}` : undefined}
      className="flex flex-col gap-3"
    >
      {withoutDriver ? (
        <h3 id={`without-${session.id}`} className="text-h4">
          {t("withoutTitle")}
        </h3>
      ) : null}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1.5 text-xs font-medium">{t("legend")}</legend>
        {(["justified", "unjustified"] as const).map((value) => (
          <RadioCard
            key={value}
            name={`decision-${session.id}`}
            value={value}
            checked={decision === value}
            onChange={() => setDecision(value)}
            title={t(value)}
          />
        ))}
      </fieldset>
      <Field
        label={withoutDriver ? t("noteLabel") : t("reason")}
        required
        error={missing ? (withoutDriver ? t("noteMissing") : t("reasonMissing")) : undefined}
      >
        <Textarea
          rows={3}
          value={reason}
          placeholder={withoutDriver ? t("notePlaceholder") : t("placeholder")}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <Button type="submit" disabled={busy}>
        {busy ? t("sending") : label}
      </Button>
      <p className="text-2xs text-muted">{t("note")}</p>
    </form>
  );
}

function CountForm({ session, onDone }: { session: CashSession; onDone: () => void }) {
  const t = useTranslations("backoffice.cash.count");
  const locale = useLocale() as Locale;
  const { client, busy, error, run } = useStep(onDone);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<"amount" | "reason" | null>(null);
  const parsed = parseMillimes(amount, locale);
  const counted = parsed.ok ? parsed.millimes : null;
  const gap = counted === null ? null : gapOf(counted, session.expected.total_millimes);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (counted === null) return setProblem("amount");
    const text = reason.trim();
    if (gap !== 0 && text === "") return setProblem("reason");
    setProblem(null);
    void run(`${counted}\n${text}`, (key) =>
      countCashSession(
        client,
        session.id,
        text === "" ? { counted_millimes: counted } : { counted_millimes: counted, reason: text },
        key,
      ),
    );
  };
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <h3 className="text-h4">{t("title")}</h3>
      <Field
        label={t("amount")}
        hint={t("hint")}
        required
        error={problem === "amount" ? t("amountInvalid") : undefined}
      >
        <Input
          dir="ltr"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </Field>
      {gap !== null ? (
        <p className="text-sm font-medium" aria-live="polite">
          {t.rich("gapPreview", { amount: () => <Money millimes={gap} /> })}
        </p>
      ) : null}
      <Field label={t("reason")} error={problem === "reason" ? t("reasonMissing") : undefined}>
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <Button type="submit" disabled={busy}>
        {busy ? t("sending") : t("submit")}
      </Button>
    </form>
  );
}
