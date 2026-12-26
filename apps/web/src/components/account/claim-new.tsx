"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  CLAIM_MESSAGE_MAX_CHARS,
  findingProblem,
  hasReportDelay,
  isValidTrackingCode,
  normalizeTrackingCode,
} from "@fastgo/domain";
import { Alert, Button, Card, Field, Icon, Input, Ltr, Select, Textarea } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import { CLAIM_CATEGORIES, type AttachmentMeta, type ClaimCategory } from "@/lib/data/claim-model";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { claimsPort } from "@/lib/data";
import { FINDING_ERRORS, type ClaimContext, type ClaimError } from "@/lib/data/claims";
import { useSession } from "@/lib/data/use-session";
import { useCatalog } from "@/components/order/use-catalog";
import { todayTunis } from "@/lib/data/orders-page";
import { now } from "@/lib/order/clock";
import { useAppFrame, useStillHere } from "./app-frame";
import { AttachmentsField, isBadRow, isPendingRow } from "./attachments-field";
import { ClaimRules, useLostSend, useRequestKey } from "./claim-parts";
import { useAttachments } from "./use-attachments";
import { useLoader } from "./use-loader";

type Ready = Extract<ClaimContext, { status: "ready" }>;

/**
 * C07, new claim (ESP-06). `?commande=<code>` (the CMD-08 link) opens the form for that order;
 * `?facture=<number>` ("Contester" on C05) for one of that invoice's orders: with several, the
 * client must pick one first. The URL is the source of truth, as on C02. Without `?commande` a company
 * types the tracking number, also for an invoice of several orders (a monthly one can carry hundreds).
 * A company `user` sees no invoice (H5): `?facture` is ignored for them and no invoice is read.
 */
export function ClaimNew({ space }: { space: OrderSpace }) {
  const { claims, merchant } = ORDER_SPACES[space];
  const t = useTranslations("claims.new");
  const app = useAppFrame();
  const params = useSearchParams();
  const { catalog } = useCatalog();
  const commande = params.get("commande");
  const facture = params.get("facture");
  const { state, reload } = useLoader(
    (session) =>
      claimsPort().context(session, {
        commande,
        facture: merchant && session.role !== "admin" ? null : facture,
      }),
    `${commande}|${facture}`,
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
        <h2 className="text-h4">
          {t(merchant && !facture ? "notFound.titleCompany" : "notFound.title")}
        </h2>
        <p className="text-muted">
          {t(
            !merchant
              ? "notFound.text"
              : facture
                ? "notFound.textCompanyInvoice"
                : "notFound.textCompany",
          )}
        </p>
        <Button as={Link} href={claims} variant="secondary">
          {t("back")}
        </Button>
      </Card>
    );
  }
  const context = state.data;
  const answerHours = context.answerHours ?? catalog?.terms.claimAnswerHours ?? null;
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
      {context.invoiceNumber ? (
        <p>{t.rich("contesting", { num: () => <Ltr mono>{context.invoiceNumber}</Ltr> })}</p>
      ) : null}
      {context.invoiceNumber && !context.selected && !merchant ? (
        <PickOrder context={context} />
      ) : (
        <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-[minmax(0,1fr)_340px]">
          <ClaimForm key={context.selected?.code ?? ""} context={context} space={space} />
          <ClaimRules
            order={context.selected}
            reportDelayHours={context.reportDelayHours}
            answerHours={answerHours}
          />
        </div>
      )}
    </div>
  );
}

/** An invoice of several orders: the client picks the order the claim is about, then the form opens. */
function PickOrder({ context }: { context: Ready }) {
  const t = useTranslations("claims.new");
  const o = useTranslations("offers");
  const router = useRouter();
  const [chosen, setChosen] = useState("");
  const [error, setError] = useState(false);
  const legendId = useId();
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!chosen) {
      setError(true);
      return;
    }
    router.replace({
      pathname: "/compte/reclamations/nouvelle",
      query: { facture: context.invoiceNumber ?? "", commande: chosen },
    });
  };
  return (
    <Card className="max-w-xl">
      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <fieldset
          className="flex flex-col gap-3"
          aria-describedby={error ? `${legendId}-e` : undefined}
        >
          <legend id={legendId} className="text-h4">
            {t("pick.title")}
          </legend>
          <p className="text-muted">{t("pick.text")}</p>
          {context.orders.map((order) => (
            <label
              key={order.code}
              className="flex items-center gap-3 rounded-md border border-line px-3 py-2"
            >
              <input
                type="radio"
                name="commande"
                value={order.code}
                checked={chosen === order.code}
                onChange={() => {
                  setChosen(order.code);
                  setError(false);
                }}
                className="size-4 accent-orange"
              />
              <Ltr mono>{order.code}</Ltr>
              <span className="text-muted">{o(`${order.service}.name`)}</span>
            </label>
          ))}
          {error ? (
            <p id={`${legendId}-e`} role="alert" className="text-2xs font-medium text-danger">
              {t("errors.orderRequired")}
            </p>
          ) : null}
        </fieldset>
        <Button type="submit">{t("pick.continue")}</Button>
      </form>
    </Card>
  );
}

type Errors = Partial<Record<"order" | "category" | "foundOn" | "message", string>>;

type FindingError = Extract<ClaimError, `found${string}`> | "reportedLate";
const isFindingError = (error: ClaimError): error is FindingError =>
  error === "reportedLate" || error.startsWith("found");

function ClaimForm({ context, space }: { context: Ready; space: OrderSpace }) {
  const { base, claims, merchant } = ORDER_SPACES[space];
  const t = useTranslations("claims.new");
  const m = useTranslations("merchantOrders");
  const c = useTranslations("claims.category");
  const o = useTranslations("offers");
  const e = useTranslations("claims.new.errors");
  const router = useRouter();
  const session = useSession();
  const locale = useLocale();
  const port = claimsPort();
  const app = useAppFrame();
  const stillHere = useStillHere();
  const formRef = useRef<HTMLFormElement>(null);
  const attachments = useAttachments(session);
  const fromInvoice = context.invoiceNumber !== null;
  // A company may have thousands of orders: it types the number instead of picking it in a list.
  const typed = merchant && !context.selected;
  const [orderCode, setOrderCode] = useState(context.selected?.code ?? "");
  const [category, setCategory] = useState<ClaimCategory | "">(fromInvoice ? "billing" : "");
  const [foundOn, setFoundOn] = useState("");
  const [foundTime, setFoundTime] = useState("");
  /** R801: the server refused the claim as too late. */
  const [late, setLate] = useState(false);
  const [message, setMessage] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const dated = hasReportDelay(category);
  /** A send was refused because of a file. */
  const [filesBlocked, setFilesBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  // Also between two clicks of the same frame, and across the wait for the uploads.
  const inFlight = useRef(false);

  const [problem, setProblem] = useState<string | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);
  /** A claim whose answer was lost may be there already. */
  const [maybeSent, setMaybeSent] = useState(false);
  const lostSend = useLostSend();

  const categories = CLAIM_CATEGORIES.filter((value) => (value === "billing") === fromInvoice);
  const keys = useRequestKey();

  // After a failed submit the focus goes to the first field in error.
  useEffect(() => {
    if (focusNonce === 0) return;
    formRef.current
      ?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid="true"]')
      ?.focus();
  }, [focusNonce]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (inFlight.current || !session) return;
    const next: Errors = {};
    if (typed) {
      if (!orderCode.trim()) next.order = e("numberRequired");
      else if (!isValidTrackingCode(orderCode)) next.order = e("numberInvalid");
      else if (
        fromInvoice &&
        !context.orders.some((order) => order.code === normalizeTrackingCode(orderCode))
      ) {
        next.order = e("notOnInvoice");
      }
    } else if (!orderCode) next.order = e("orderRequired");
    if (!category) next.category = e("categoryRequired");
    const finding = dated ? { foundOn, foundTime: foundTime || null } : undefined;
    if (finding) {
      if (!foundOn) next.foundOn = e("foundOnRequired");
      else {
        // The pickup is not known here: only the server can say the date is before it.
        const found = findingProblem(finding, { atMs: now(), earliestMs: 0 });
        if (found) next.foundOn = e(FINDING_ERRORS[found]);
      }
    }
    if (!message.trim()) next.message = e("messageRequired");
    else if (port.messageProblem(message)) {
      next.message = e("messageTooLong", { max: CLAIM_MESSAGE_MAX_CHARS });
    }
    const badFile = attachments.rows.some(isBadRow);
    setErrors(next);
    setLate(false);
    setFilesBlocked(badFile);
    setProblem(null);
    setMaybeSent(false);
    if (badFile || Object.keys(next).length > 0) {
      setFocusNonce((n) => n + 1);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const release = () => {
      inFlight.current = false;
      setBusy(false);
    };
    const code = typed ? normalizeTrackingCode(orderCode) : orderCode;
    let posted: AttachmentMeta[] = [];
    try {
      const files = await attachments.settle();
      if (!stillHere(session.accountId)) return;
      if (files === null) {
        release();
        setFilesBlocked(true);
        setFocusNonce((n) => n + 1);
        return;
      }
      const fingerprint = JSON.stringify([
        code,
        category,
        context.invoiceNumber,
        finding?.foundOn ?? null,
        finding?.foundTime ?? null,
        message,
        files.map((f) => f.id),
      ]);
      posted = files;
      const result = await port.create(
        session,
        {
          orderCode: code,
          category: category as ClaimCategory,
          ...(finding ? { finding } : {}),
          invoiceNumber: context.invoiceNumber,
          message,
          attachments: files,
        },
        keys.keyFor(fingerprint),
      );
      if (!stillHere(session.accountId)) return;
      if (result.status === "created") {
        keys.forget(fingerprint);
        // In the app, Back from the new claim must not reopen the sent form.
        if (app) router.replace(`${claims}/${result.ref}`);
        else router.push(`${claims}/${result.ref}`);
        return;
      }
      if (result.error === "attachmentsExpired" && lostSend.wasSent(files)) {
        setMaybeSent(true);
      } else if (result.error === "attachmentsExpired") {
        attachments.expire();
        setFilesBlocked(true);
        setFocusNonce((n) => n + 1);
      } else if (isFindingError(result.error)) {
        setErrors({ foundOn: e(result.error) });
        setLate(result.error === "reportedLate");
        setFocusNonce((n) => n + 1);
      } else if (result.error === "messageTooLong") {
        // The server counts the text as sent: the field says so, as the form would have.
        setErrors({ message: e("messageTooLong", { max: CLAIM_MESSAGE_MAX_CHARS }) });
        setFocusNonce((n) => n + 1);
      } else if (typed && result.error === "orderNotFound") {
        setErrors({ order: e("notInCompany") });
        setFocusNonce((n) => n + 1);
      } else setProblem(e(result.error === "wait" ? "fileWait" : "refused"));
    } catch (error) {
      if (!stillHere(session.accountId)) return;
      // 401: the session is gone, so the person signs in again and comes back here.
      if (error instanceof AuthRequiredError) {
        leaveForSignInOnce(locale, window.location.pathname + window.location.search);
        return;
      }
      // The answer may have been lost after the claim was saved: the same key makes a retry safe.
      lostSend.lost(posted);
      setProblem(e("network"));
    }
    release();
  };

  /** Another order, date or subject is another question: the refusal of the last one no longer holds. */
  const clearFinding = () => {
    setLate(false);
    setErrors(({ foundOn: _old, ...rest }) => rest);
  };

  return (
    <Card>
      <form ref={formRef} onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        {context.selected || (fromInvoice && !typed) ? (
          <p className="flex flex-col gap-0.5 text-sm">
            <span className="font-medium text-ink">{t("order")}</span>
            <Ltr mono>{orderCode}</Ltr>
          </p>
        ) : typed ? (
          <div className="flex flex-col gap-1">
            <Field label={t("number")} error={errors.order} hint={t("numberHint")} required>
              <Input
                value={orderCode}
                readOnly={busy}
                onChange={(event) => {
                  setOrderCode(event.target.value);
                  clearFinding();
                }}
                dir="ltr"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                className="font-mono"
              />
            </Field>
            <Link
              href={base}
              className="self-start text-sm font-semibold text-orange-dark underline"
            >
              {m("viewOrders")}
            </Link>
          </div>
        ) : (
          <Field label={t("order")} error={errors.order} required>
            <Select
              value={orderCode}
              aria-disabled={busy || undefined}
              onChange={(event) => {
                if (busy) return;
                setOrderCode(event.target.value);
                clearFinding();
              }}
            >
              <option value="">{t("orderPlaceholder")}</option>
              {context.orders.map((order) => (
                <option key={order.code} value={order.code}>
                  {t("orderOption", { code: order.code, service: o(`${order.service}.name`) })}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label={t("category")} error={errors.category} required>
          <Select
            value={category}
            aria-disabled={busy || undefined}
            onChange={(event) => {
              if (busy) return;
              setCategory(event.target.value as ClaimCategory | "");
              clearFinding();
            }}
          >
            <option value="">{t("categoryPlaceholder")}</option>
            {categories.map((value) => (
              <option key={value} value={value}>
                {c(value)}
              </option>
            ))}
          </Select>
        </Field>
        {dated ? (
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <Field label={t("foundOn")} hint={t("foundOnHint")} error={errors.foundOn} required>
              <Input
                type="date"
                dir="ltr"
                value={foundOn}
                max={todayTunis(now())}
                readOnly={busy}
                onChange={(event) => {
                  setFoundOn(event.target.value);
                  clearFinding();
                }}
              />
            </Field>
            <Field label={t("foundTime")}>
              <Input
                type="time"
                dir="ltr"
                value={foundTime}
                readOnly={busy}
                onChange={(event) => {
                  setFoundTime(event.target.value);
                  clearFinding();
                }}
              />
            </Field>
          </div>
        ) : null}
        {dated && late ? (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {t("reportedLate")}
              <Button as={Link} href="/contact" size="sm" variant="secondary" className="h-11">
                {t("contact")}
              </Button>
            </span>
          </Alert>
        ) : null}
        <Field label={t("message")} error={errors.message} required>
          <Textarea
            value={message}
            readOnly={busy}
            onChange={(event) => setMessage(event.target.value)}
          />
        </Field>
        <AttachmentsField attachments={attachments} blocked={filesBlocked} locked={busy} />
        {problem ? <Alert tone="error">{problem}</Alert> : null}
        {maybeSent ? (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {e("maybeSent")}
              <Button as={Link} href={claims} size="sm" variant="secondary" className="h-11">
                {t("viewClaims")}
              </Button>
            </span>
          </Alert>
        ) : null}
        <Button type="submit" aria-disabled={busy || undefined}>
          {!busy
            ? t("submit")
            : attachments.rows.some(isPendingRow)
              ? t("sendingFiles")
              : t("sending")}
        </Button>
      </form>
    </Card>
  );
}
