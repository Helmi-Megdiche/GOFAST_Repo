import { useEffect, useRef, useState, type FormEvent } from "react";
import { Navigate, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { millimesInputText, parseMillimes } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n";
import { Alert, Field, Icon, Input, Ltr, Textarea } from "@fastgo/ui";
import { BackArrow, TitleBar } from "@/components/title-bar";
import { BigAmount } from "@/components/big-amount";
import { BigButton } from "@/components/big-button";
import { DateTime, Money } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { apart } from "@/lib/apart";
import { cashPort, type CashRefusal, type CashSession } from "@/lib/data";
import { now } from "@/lib/clock";
import { POLL_MS } from "@/lib/poll";

type Read =
  | { status: "loading" }
  | { status: "error" }
  | { status: "gone" }
  /** `at` is when it was read: the answer delay of a count is compared with it. */
  | { status: "ok"; session: CashSession; at: number };

/** GH-466: the gap was settled without the driver, who can still answer once (the answer is kept, the decision stands). */
const unanswered = (s: CashSession) => s.settledWithoutDriver && s.driverConfirmedAt === null;

/** One idempotency key per content: made at the first tap and reused on a retry (the server replays by key), new when the content changes. */
function useKey() {
  const ref = useRef<{ content: string; key: string } | null>(null);
  return (content: string) => {
    if (ref.current === null || ref.current.content !== content)
      ref.current = { content, key: crypto.randomUUID() };
    return ref.current.key;
  };
}

/**
 * AL17 (LIV-09, R702, R705, T27): the handover of the driver's cash. `open`: declare the amount (prefilled with the expected total, editable).
 * `declared`: waiting for the cashier, the session is read again every POLL_MS. `counted`: the counted amount, the gap and the cashier's
 * reason; the driver agrees or disagrees (a reason is needed). Then both receipts, read from the session. The mockup's QR code is left out:
 * the contract has no handover token to put in it (the cashier finds the driver's session by name).
 */
export function HandoverScreen() {
  const t = useTranslations("driverApp.handover");
  const locale = useLocale();
  const { id = "" } = useParams();
  const [read, setRead] = useState<Read>({ status: "loading" });
  const latest = useRef(0);

  async function reload() {
    const mine = ++latest.current;
    try {
      const session = await cashPort().session(id);
      if (mine === latest.current)
        setRead(session === null ? { status: "gone" } : { status: "ok", session, at: now() });
    } catch {
      if (mine === latest.current)
        setRead((was) => (was.status === "ok" ? was : { status: "error" }));
    }
  }
  useEffect(() => {
    const again = () => void reload();
    queueMicrotask(again);
    const timer = window.setInterval(again, POLL_MS);
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (read.status === "gone") return <Navigate to={`/${locale}/caisse`} replace />;
  if (read.status !== "ok")
    return (
      <div className="flex flex-1 flex-col gap-4 px-4 py-6">
        <TitleBar
          focusKey="handover"
          back={<BackArrow to={`/${locale}/caisse`} label={t("back")} />}
        >
          {t("title")}
        </TitleBar>
        {read.status === "error" ? (
          <Alert tone="error" className="text-start">
            {t("refusal.offline")}
          </Alert>
        ) : null}
      </div>
    );

  const { session } = read;
  const update = (next: CashSession) => setRead({ status: "ok", session: next, at: now() });
  return (
    <div className="flex flex-1 flex-col gap-4 px-4 py-6">
      <TitleBar
        focusKey={`${session.status} ${session.driverConfirmedAt ?? ""}`}
        back={<BackArrow to={`/${locale}/caisse`} label={t("back")} />}
      >
        {t("title")}
      </TitleBar>
      {session.status === "open" ? (
        <Declare session={session} onDone={update} onStale={() => void reload()} />
      ) : session.status === "declared" ? (
        <Waiting session={session} />
      ) : session.status === "counted" || unanswered(session) ? (
        <Counted session={session} at={read.at} onDone={update} onStale={() => void reload()} />
      ) : (
        <Done session={session} />
      )}
    </div>
  );
}

function refusalText(
  reason: CashRefusal,
  t: ReturnType<typeof useTranslations<"driverApp.handover">>,
  tg: (k: "genericError") => string,
) {
  return reason === "noCash" ||
    reason === "notOpen" ||
    reason === "notCounted" ||
    reason === "offline"
    ? t(`refusal.${reason}`)
    : tg("genericError");
}

function Declare({
  session,
  onDone,
  onStale,
}: {
  session: CashSession;
  onDone(s: CashSession): void;
  onStale(): void;
}) {
  const t = useTranslations("driverApp.handover");
  const tApp = useTranslations("driverApp");
  const locale = useLocale();
  const keyFor = useKey();
  const tCash = useTranslations("driverApp.cash");
  const { delivery } = useMissions();
  // A cash entry still queued is not in the expected total: the handover waits for it.
  const queued = delivery.items.some((i) => i.kind === "cash");
  const [amount, setAmount] = useState(() => millimesInputText(session.expected.total, locale));
  const [error, setError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || queued) return;
    const parsed = parseMillimes(amount, locale);
    if (!parsed.ok) return setError(t("amountInvalid"));
    if (parsed.millimes === null) return setError(t("amountMissing"));
    setError(null);
    setAlert(null);
    setBusy(true);
    try {
      const out = await cashPort().declare(
        session.id,
        parsed.millimes,
        keyFor(String(parsed.millimes)),
      );
      if (out.ok) return onDone(out.value);
      setAlert(refusalText(out.reason, t, tApp));
      if (out.reason === "notOpen" || out.reason === "noCash") onStale();
    } catch {
      setAlert(tApp("genericError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="flex flex-1 flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
      <p className="text-sm text-muted">{t("intro")}</p>
      <p className="text-center text-sm">
        {t.rich("expected", { amount: () => <Money millimes={session.expected.total} /> })}
      </p>
      <Field label={t("amountLabel")} error={error ?? undefined}>
        <Input
          dir="ltr"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
      </Field>
      {queued ? (
        <Alert tone="warning" className="text-start">
          {tCash("queuedBlock")}
        </Alert>
      ) : null}
      {alert === null ? null : (
        <Alert tone="error" className="text-start">
          {alert}
        </Alert>
      )}
      <BigButton type="submit" disabled={busy || queued}>
        {busy ? t("sending") : t("declare")}
      </BigButton>
    </form>
  );
}

function Waiting({ session }: { session: CashSession }) {
  const t = useTranslations("driverApp.handover");
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <p className="text-lg font-semibold">{t("waitingTitle")}</p>
      <div className="self-stretch">
        <p className="text-sm text-muted">{t("waitingAmount")}</p>
        <BigAmount
          millimes={session.declaredMillimes ?? 0}
          className="font-display text-5xl font-bold"
          testId="declared"
        />
      </div>
      <p className="text-sm" role="status">
        {t("waitingBody")}
      </p>
      <Alert tone="info" className="w-full text-start">
        {t("waitingReceipt")}
      </Alert>
    </div>
  );
}

function Counted({
  session,
  at,
  onDone,
  onStale,
}: {
  session: CashSession;
  at: number;
  onDone(s: CashSession): void;
  onStale(): void;
}) {
  const t = useTranslations("driverApp.handover");
  const tApp = useTranslations("driverApp");
  const keyFor = useKey();
  const [disagreeing, setDisagreeing] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gap = session.gapMillimes ?? 0;
  const due = gap === 0 ? null : session.driverAnswerDueAt;

  async function answer(agree: boolean) {
    if (busy) return;
    const why = reason.trim();
    if (!agree && why === "") return setError(t("reasonMissing"));
    setError(null);
    setAlert(null);
    setBusy(true);
    try {
      const out = await cashPort().confirm(
        session.id,
        agree ? { agree: true } : { agree: false, reason: why },
        keyFor(JSON.stringify([agree, why])),
      );
      if (out.ok) return onDone(out.value);
      setAlert(refusalText(out.reason, t, tApp));
      if (out.reason === "notCounted") onStale();
    } catch {
      setAlert(tApp("genericError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <h2 className="font-semibold">{t("countedTitle")}</h2>
      {session.countedBy === null ? null : (
        <p className="text-sm text-muted">
          {t("countedBy", { name: apart(session.countedBy.name) })}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-2xl border border-line bg-surface p-4 text-sm">
        <dt className="text-muted">{t("declared")}</dt>
        <dd className="text-end font-semibold">
          <Money millimes={session.declaredMillimes ?? 0} />
        </dd>
        <dt className="text-muted">{t("counted")}</dt>
        <dd className="text-end font-semibold" data-testid="counted">
          <Money millimes={session.countedMillimes ?? 0} />
        </dd>
        <dt className="text-muted">{t("gap")}</dt>
        <dd className="text-end font-semibold" data-testid="gap">
          {gap === 0
            ? t("gapNone")
            : gap < 0
              ? t.rich("gapShort", { amount: () => <Money millimes={-gap} /> })
              : t.rich("gapOver", { amount: () => <Money millimes={gap} /> })}
        </dd>
      </dl>
      {session.countReason === null ? null : (
        <p className="text-sm">{t("cashierReason", { reason: session.countReason })}</p>
      )}
      {unanswered(session) ? (
        <p className="text-sm font-semibold">
          {t(gap === 0 ? "closedUnconfirmed" : "settledWithout")}
        </p>
      ) : null}
      {due === null ? null : (
        <p className="text-sm font-semibold">
          {t.rich(at >= Date.parse(due) ? "answerOverdue" : "answerBefore", {
            when: () => <DateTime value={due} />,
          })}
        </p>
      )}
      {alert === null ? null : (
        <Alert tone="error" className="text-start">
          {alert}
        </Alert>
      )}
      {disagreeing ? (
        <div className="flex flex-col gap-3">
          <Field label={t("disagreeLabel")} error={error ?? undefined}>
            <Textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <BigButton disabled={busy} onClick={() => void answer(false)}>
            {t("disagreeSend")}
          </BigButton>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <BigButton disabled={busy} onClick={() => void answer(true)}>
            {t("agree")}
          </BigButton>
          <BigButton variant="secondary" disabled={busy} onClick={() => setDisagreeing(true)}>
            {t("disagree")}
          </BigButton>
        </div>
      )}
    </div>
  );
}

function Done({ session }: { session: CashSession }) {
  const t = useTranslations("driverApp.handover");
  const locale = useLocale();
  const closed = session.status === "closed";
  // R704: an unjustified gap is in the hands of management (`escalated`); `gapPending` is the accountant's.
  const escalated = session.status === "escalated";
  // GH-466: the answer came after the gap was settled without the driver; it is kept and changes nothing.
  const late = session.settledWithoutDriver && session.driverConfirmedAt !== null;
  // #618: gapPending waits for the accountant whichever side the driver took; unknown names neither.
  const [titleKey, bodyKey] = late
    ? (["lateTitle", "lateBody"] as const)
    : closed
      ? (["closedTitle", null] as const)
      : escalated
        ? (["escalatedTitle", "escalatedBody"] as const)
        : session.driverAgreed === true
          ? (["gapAgreedTitle", "gapAgreedBody"] as const)
          : session.driverAgreed === false
            ? (["gapPendingTitle", "gapPendingBody"] as const)
            : (["lateTitle", "gapPendingBody"] as const);
  const title = t(titleKey);
  // WA8: with no gap nothing was decided before their late answer.
  const body =
    bodyKey === null ? null : t(late && session.gapMillimes === 0 ? "lateClosedBody" : bodyKey);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col items-center gap-2 text-center">
        <span className="flex size-16 items-center justify-center rounded-full bg-success-light text-success">
          <Icon name="check" size="xl" />
        </span>
        <h2 className="font-display text-xl font-semibold">{title}</h2>
        {body === null ? null : <p className="text-sm text-muted">{body}</p>}
      </div>
      {session.receipts.length === 0 ? null : (
        <section className="flex flex-col gap-2">
          <h3 className="font-semibold">{t("receiptsTitle")}</h3>
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
            {session.receipts.map((receipt) => (
              <li key={receipt.party} className="flex items-center gap-3 px-4 py-3">
                <Icon name="rcpt" />
                <span className="flex flex-col gap-0.5">
                  <span className="font-semibold">{t(`receipt.${receipt.party}`)}</span>
                  <span className="text-xs text-muted">
                    {t.rich("receiptLine", {
                      number: receipt.number,
                      time: formatDate(receipt.issuedAt, locale, "time"),
                      ltr: (c) => <Ltr className="font-mono">{c}</Ltr>,
                    })}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
