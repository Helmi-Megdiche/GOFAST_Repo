"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CLAIM_MESSAGE_MAX_CHARS, tunisTimeToUtc } from "@fastgo/domain";
import { Alert, Button, Card, Field, Icon, KeyValue, Ltr, Textarea } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { claimsPort } from "@/lib/data";
import type { AttachmentMeta } from "@/lib/data/claim-model";
import type { ClaimDetail, ClaimMessageView } from "@/lib/data/claims";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { useSession } from "@/lib/data/use-session";
import { useAppFrame, useStillHere } from "./app-frame";
import { AttachmentsField, isBadRow, isPendingRow } from "./attachments-field";
import {
  ClaimRules,
  ClaimStateBadge,
  LinkedOrder,
  useLostSend,
  useRequestKey,
} from "./claim-parts";
import { MessageFiles } from "./message-files";
import { useAttachments } from "./use-attachments";
import { useLoader } from "./use-loader";

/** C07, one claim (ESP-06): the thread without internal notes (T30), the reply, the reopening (R804). */
export function ClaimDetailView({ reference, space }: { reference: string; space: OrderSpace }) {
  const { claims, merchant } = ORDER_SPACES[space];
  const t = useTranslations("claims.detail");
  const { state, reload, refresh } = useLoader(
    (session) => claimsPort().get(session, reference),
    reference,
  );

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }
  if (state.data.status === "notFound") {
    return (
      <Card className="flex flex-col items-start gap-3">
        <h2 className="text-h4">{t("notFound.title")}</h2>
        <p className="text-muted">{t(merchant ? "notFound.textCompany" : "notFound.text")}</p>
        <Button as={Link} href={claims} variant="secondary">
          {t("back")}
        </Button>
      </Card>
    );
  }
  return <Found claim={state.data.claim} space={space} onRefresh={refresh} />;
}

type Notice = "notClosed" | "closedNow" | null;

function Found({
  claim,
  space,
  onRefresh,
}: {
  claim: ClaimDetail;
  space: OrderSpace;
  /** Behind what is shown. Never a reload: one that fails swaps the page, and the typed reply, for an error. */
  onRefresh: () => Promise<boolean>;
}) {
  const [notice, setNotice] = useState<Notice>(null);
  const t = useTranslations("claims.detail");
  const c = useTranslations("claims.category");
  const app = useAppFrame();
  const { base, claims, invoices, merchant } = ORDER_SPACES[space];
  const session = useSession();
  return (
    <div className="flex flex-col gap-6">
      {app ? null : (
        <Link
          href={claims}
          className="flex items-center gap-1.5 self-start text-sm font-semibold text-orange-dark"
        >
          <Icon name="al" size="sm" />
          {t("back")}
        </Link>
      )}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-2">
          <h2 className="text-2xl font-semibold text-ink">{c(claim.category)}</h2>
          <Ltr mono className="text-muted">
            {claim.ref}
          </Ltr>
        </div>
        <ClaimStateBadge state={claim.state} />
      </div>

      {notice ? (
        <Alert tone="info">{t(notice === "notClosed" ? "reopen.notClosed" : "closedNow")}</Alert>
      ) : null}
      {claim.state === "toComplete" ? <Alert tone="warning">{t("toComplete")}</Alert> : null}
      {claim.state === "archived" ? <Alert tone="info">{t("archived")}</Alert> : null}

      <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card className="flex flex-col gap-4">
            <h3 className="text-h5">{t("thread")}</h3>
            <ul className="flex flex-col gap-3">
              {claim.messages.map((message) => (
                <MessageItem
                  key={message.id}
                  reference={claim.ref}
                  message={message}
                  merchant={merchant}
                />
              ))}
            </ul>
          </Card>
          {/* Always there: a claim closed meanwhile must not throw away what was typed. */}
          <ReplyForm
            claim={claim}
            closed={!claim.canReply}
            canReopen={claim.canReopen}
            onRefresh={onRefresh}
            onStale={setNotice}
          />
          {claim.canReopen ? (
            <ReopenBlock claim={claim} onRefresh={onRefresh} setNotice={setNotice} />
          ) : null}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <Card className="flex flex-col gap-3">
            <LinkedOrder order={claim.order} />
            {claim.foundOn ? (
              <KeyValue
                items={[
                  {
                    term: t("foundOn"),
                    value: <FoundAt date={claim.foundOn} time={claim.foundTime} />,
                  },
                ]}
              />
            ) : null}
            {claim.invoiceNumber && (!merchant || session?.role === "admin") ? (
              <KeyValue
                items={[
                  {
                    term: t("invoice"),
                    value: (
                      <Link
                        href={`${invoices}/${claim.invoiceNumber}`}
                        className="text-orange-dark"
                      >
                        <Ltr mono>{claim.invoiceNumber}</Ltr>
                      </Link>
                    ),
                  },
                ]}
              />
            ) : null}
            <Link
              href={`${base}/${claim.order.code}`}
              className="text-sm font-semibold text-orange-dark"
            >
              {t("viewOrder")}
            </Link>
          </Card>
          <ClaimRules
            order={claim.order}
            reportDelayHours={claim.reportDelayHours}
            answerHours={claim.answerHours}
          />
        </div>
      </div>
    </div>
  );
}

/** R801: the stated finding, a Tunis day with its hour when it was given. */
function FoundAt({ date, time }: { date: string; time: string | null }) {
  const noon = Date.parse(`${date}T12:00:00Z`);
  return time ? (
    <DateTime value={tunisTimeToUtc(noon, 0, time)} />
  ) : (
    <DateTime value={noon} style="date" />
  );
}

/** C07: the account's messages on a neutral fill, GOFAST's on the soft orange with a border. */
function MessageItem({
  reference,
  message,
  merchant,
}: {
  reference: string;
  message: ClaimMessageView;
  merchant: boolean;
}) {
  const t = useTranslations("claims.detail");
  const own = message.from === "you";
  return (
    <li
      className={`flex flex-col gap-1 rounded-lg border px-4 py-3 ${
        own ? "border-transparent bg-fill-subtle" : "border-orange-border bg-orange-light"
      }`}
    >
      <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
        <span className="font-medium text-ink">
          {/* A colleague may have written it: a company reads "your company", not "you". */}
          {own ? t(merchant ? "company" : "you") : t("staff")}
        </span>
        <DateTime value={message.at} />
      </p>
      {/* Written by a person, in any language: the text picks its own direction. */}
      <p dir="auto" className="whitespace-pre-line">
        {message.body}
      </p>
      {message.attachments.length > 0 ? (
        <MessageFiles reference={reference} files={message.attachments} />
      ) : null}
    </li>
  );
}

function ReplyForm({
  claim,
  closed,
  canReopen,
  onRefresh,
  onStale,
}: {
  claim: ClaimDetail;
  /** No reply can be sent: the form only keeps what was typed, if anything. */
  closed: boolean;
  canReopen: boolean;
  onRefresh: () => Promise<boolean>;
  onStale: (kind: "closedNow") => void;
}) {
  const reference = claim.ref;
  const t = useTranslations("claims.detail.reply");
  const d = useTranslations("claims.detail");
  const n = useTranslations("claims.new");
  const e = useTranslations("claims.new.errors");
  const session = useSession();
  const locale = useLocale();
  const port = claimsPort();
  const attachments = useAttachments(session);
  const formRef = useRef<HTMLFormElement>(null);
  const [message, setMessage] = useState("");
  const [filesBlocked, setFilesBlocked] = useState(false);
  const [focusNonce, setFocusNonce] = useState(0);
  // Also between two clicks of the same frame, and across the wait for the uploads.
  const inFlight = useRef(false);
  const [error, setError] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const keys = useRequestKey();
  const stillHere = useStillHere();
  /** A reply whose answer was lost may be there already. */
  const [maybeSent, setMaybeSent] = useState(false);
  /** The reply was sent, but the thread could not be read again: what was on screen then. Any good read replaces it. */
  const [unread, setUnread] = useState<ClaimDetail | null>(null);
  const sentUnread = unread === claim;
  const lostSend = useLostSend();
  const refreshing = useRef(false);
  const [refreshFailed, setRefreshFailed] = useState(false);

  // Behind what is shown: a failed read must not swap the page, and the typed reply, for an error.
  const onReadAgain = async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setRefreshFailed(false);
    const done = await onRefresh();
    refreshing.current = false;
    setRefreshFailed(!done);
  };

  // After a send stopped by a file, the focus goes to that file.
  useEffect(() => {
    if (focusNonce === 0) return;
    formRef.current?.querySelector<HTMLElement>('[data-invalid="true"]')?.focus();
  }, [focusNonce]);

  const blockOnFiles = () => {
    setFilesBlocked(true);
    setFocusNonce((count) => count + 1);
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (closed || inFlight.current || !session) return;
    setProblem(null);
    setMaybeSent(false);
    setUnread(null);
    setRefreshFailed(false);
    if (!message.trim()) {
      setError(e("messageRequired"));
      return;
    }
    if (port.messageProblem(message)) {
      setError(e("messageTooLong", { max: CLAIM_MESSAGE_MAX_CHARS }));
      return;
    }
    setError(undefined);
    if (attachments.rows.some(isBadRow)) {
      blockOnFiles();
      return;
    }
    setFilesBlocked(false);
    inFlight.current = true;
    setBusy(true);
    const release = () => {
      inFlight.current = false;
      setBusy(false);
    };
    let posted: AttachmentMeta[] = [];
    try {
      const files = await attachments.settle();
      if (!stillHere(session.accountId)) return;
      if (files === null) {
        release();
        blockOnFiles();
        return;
      }
      const fingerprint = JSON.stringify([reference, message, files.map((f) => f.id)]);
      posted = files;
      const result = await port.postMessage(
        session,
        reference,
        { message, attachments: files },
        keys.keyFor(fingerprint),
      );
      if (!stillHere(session.accountId)) return;
      if (result.status === "sent") {
        // S1: a success ends this request; the same text sent again later is a new one.
        keys.forget(fingerprint);
        setMessage("");
        attachments.clear();
        // Not awaited: the next reply can be typed meanwhile.
        void onRefresh().then((read) => setUnread(read ? null : claim));
      } else if (result.status === "closed" || result.status === "archived") {
        // Behind what is shown, as onReadAgain: a failed read keeps the page and the text.
        const read = await onRefresh();
        if (!stillHere(session.accountId)) return;
        if (read) onStale("closedNow");
        else setProblem(d("error.title"));
      } else if (result.status === "refused" && result.error === "attachmentsExpired") {
        if (lostSend.wasSent(files)) setMaybeSent(true);
        else {
          attachments.expire();
          blockOnFiles();
        }
      } else if (result.status === "refused" && result.error === "messageTooLong") {
        setError(e("messageTooLong", { max: CLAIM_MESSAGE_MAX_CHARS }));
      } else {
        setProblem(e("refused"));
      }
    } catch (error) {
      if (!stillHere(session.accountId)) return;
      // 401: the session is gone, so the person signs in again and comes back here.
      if (error instanceof AuthRequiredError) {
        leaveForSignInOnce(locale, window.location.pathname);
        return;
      }
      lostSend.lost(posted);
      setProblem(e("network"));
    }
    release();
  };

  if (closed && !message && attachments.rows.length === 0 && !sentUnread) return null;

  return (
    <Card>
      <form ref={formRef} onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
        <Field label={t("label")} error={error} required>
          <Textarea
            value={message}
            readOnly={busy || closed}
            onChange={(event) => setMessage(event.target.value)}
          />
        </Field>
        {problem ? <Alert tone="error">{problem}</Alert> : null}
        {sentUnread ? (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {d("error.title")}
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-11"
                onClick={onReadAgain}
              >
                {t("refresh")}
              </Button>
            </span>
          </Alert>
        ) : null}
        {maybeSent ? (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {e("maybeSent")}
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-11"
                onClick={onReadAgain}
              >
                {t("refresh")}
              </Button>
              {refreshFailed ? <span>{d("error.title")}</span> : null}
            </span>
          </Alert>
        ) : null}
        <AttachmentsField
          attachments={attachments}
          blocked={filesBlocked}
          locked={busy || closed}
          actions={
            closed ? null : (
              <Button type="submit" aria-disabled={busy || undefined}>
                {busy && attachments.rows.some(isPendingRow) ? n("sendingFiles") : t("submit")}
              </Button>
            )
          }
        />
        {closed ? <Alert tone="info">{t(canReopen ? "keptReopen" : "keptClosed")}</Alert> : null}
      </form>
    </Card>
  );
}

function ReopenBlock({
  claim,
  onRefresh,
  setNotice,
}: {
  claim: ClaimDetail;
  onRefresh: () => Promise<boolean>;
  setNotice: (notice: Notice) => void;
}) {
  const t = useTranslations("claims.detail.reopen");
  const d = useTranslations("claims.detail");
  const e = useTranslations("claims.new.errors");
  const session = useSession();
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const stillHere = useStillHere();

  const onReopen = async () => {
    if (busy || !session) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await claimsPort().reopen(session, claim.ref);
      if (!stillHere(session.accountId)) return;
      if (result.status === "denied") setProblem(e("refused"));
      else {
        // Behind what is shown: a failed read must not swap the page, and the typed reply, for an error.
        const read = await onRefresh();
        if (!stillHere(session.accountId)) return;
        if (read) setNotice(result.status === "reopened" ? null : "notClosed");
        else setProblem(d("error.title"));
      }
    } catch (error) {
      if (!stillHere(session.accountId)) return;
      if (error instanceof AuthRequiredError) {
        leaveForSignInOnce(locale, window.location.pathname);
        return;
      }
      setProblem(e("network"));
    }
    setBusy(false);
  };

  return (
    <Card className="flex flex-col items-start gap-3">
      <p>{t("text")}</p>
      {claim.reopenableUntil ? (
        <KeyValue
          items={[
            { term: t("until"), value: <DateTime value={claim.reopenableUntil} style="date" /> },
          ]}
        />
      ) : null}
      {problem ? <Alert tone="error">{problem}</Alert> : null}
      <Button type="button" onClick={onReopen} aria-disabled={busy || undefined}>
        {t("button")}
      </Button>
    </Card>
  );
}
