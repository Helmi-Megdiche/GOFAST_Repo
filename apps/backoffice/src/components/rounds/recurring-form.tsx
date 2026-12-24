"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Checkbox, Field, Input, Ltr } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import {
  MERCHANTS_MAX,
  WEEKDAYS,
  createRecurringRound,
  fetchMerchants,
  formOfRecurring,
  merchantOptions,
  recurringBody,
  recurringMissing,
  updateRecurringRound,
  type RecurringForm as Form,
  type RecurringRound,
  type RecurringRoundWrite,
} from "@/lib/recurring-rounds";
import { NAME_MAX, RULE_REFUSALS, type RoundRefusal } from "@/lib/rounds";
import { ConfirmDialog } from "../confirm-dialog";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { useLeaveGuard } from "../zones/use-leave-guard";

/** Refusals after which what is on screen is wrong: the form closes and the list is read again. */
const STALE: RoundRefusal[] = ["recurringRoundChanged", "notFound"];

/** GES-09 A07 DR08: the same form creates a recurring round and changes one. */
export function RecurringRoundForm({
  item,
  onClose,
  onSaved,
  onStale,
}: {
  item: RecurringRound | null;
  onClose: () => void;
  onSaved: () => void;
  onStale: (refusal: RoundRefusal) => void;
}) {
  const t = useTranslations("backoffice.rounds.recurring.form");
  const days = useTranslations("backoffice.rounds.recurring.days.long");
  const everyDay = useTranslations("backoffice.rounds.recurring")("everyDay");
  const r = useTranslations("backoffice.rounds");
  const e = useTranslations("backoffice.rounds.editor");
  const { client, reload: reloadSession, signOut } = useSession();
  const router = useRouter();
  const [initial] = useState<Form>(() => formOfRecurring(item));
  const [form, setForm] = useState(initial);
  const [checked, setChecked] = useState(false);
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<{ refusal: RoundRefusal; merchant: string | null } | null>(
    null,
  );
  // RV-39: a create with no final answer keeps its key and its body; the form is locked until it is sent again.
  const [attempt, setAttempt] = useState<{ key: string; body: RecurringRoundWrite } | null>(null);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const [search, setSearch] = useState("");
  // Bumped by a send with something missing: the focus goes to the first of it.
  const [rejected, setRejected] = useState(0);
  const merchants = useRead(fetchMerchants, "recurring-merchants");
  const titleRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => {
    if (refusal) alertRef.current?.focus();
  }, [refusal]);
  useEffect(() => {
    if (!rejected) return;
    bodyRef.current
      ?.querySelector<HTMLElement>('input[aria-invalid="true"], fieldset[data-invalid] input')
      ?.focus();
  }, [rejected]);

  const dirty = JSON.stringify(recurringBody(form)) !== JSON.stringify(recurringBody(initial));
  useLeaveGuard(
    dirty,
    (go) => setLeaving(() => go),
    () =>
      void signOut().then((done) => {
        if (done) router.replace("/connexion");
      }),
  );

  const locked = sending || attempt !== null;
  const change = (next: Partial<Form>) => {
    setRefusal(null);
    setForm((f) => ({ ...f, ...next }));
  };
  const toggle = <T,>(list: readonly T[], value: T) =>
    list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  const missing = recurringMissing(form);
  const error = (field: keyof typeof missing) => checked && missing[field];

  const offered = merchants.answer?.status === "ok" ? merchants.answer.item : [];
  const options = merchantOptions(offered, item?.merchants ?? []);
  const needle = search.trim().toLocaleLowerCase();
  const shown = options.filter((m) => m.name.toLocaleLowerCase().includes(needle));
  const full = form.company_ids.length >= MERCHANTS_MAX;

  const send = async () => {
    if (sending) return;
    setChecked(true);
    if (!attempt && Object.values(missing).some(Boolean)) {
      setRejected((n) => n + 1);
      return;
    }
    const body = attempt?.body ?? recurringBody(form);
    const key = attempt?.key ?? crypto.randomUUID();
    if (!item && !attempt) setAttempt({ key, body });
    setRefusal(null);
    setSending(true);
    const result = item
      ? await updateRecurringRound(client, item.id, body, item.revision)
      : await createRecurringRound(client, key, body);
    setSending(false);
    if (result.status === "unauthorized") return reloadSession();
    if (result.status === "ok") return onSaved();
    // Only a refusal of the rules proves nothing was written.
    if (result.refusal === "unknown" || RULE_REFUSALS.some((x) => x === result.refusal))
      setAttempt(null);
    if (item && STALE.includes(result.refusal)) return onStale(result.refusal);
    const id = result.merchant === null ? undefined : body.company_ids[result.merchant];
    setRefusal({
      refusal: result.refusal,
      merchant: options.find((m) => m.company_id === id)?.name ?? null,
    });
  };

  const message = () => {
    if (!refusal) return null;
    if (refusal.refusal === "notAMerchant" && refusal.merchant !== null)
      return t.rich("notAMerchant", { name: () => <bdi>{refusal.merchant}</bdi> });
    if (refusal.refusal === "notFound" || refusal.refusal === "forbidden")
      return t(refusal.refusal);
    return r(`refusals.${refusal.refusal}`);
  };

  return (
    <div ref={bodyRef} className="flex min-w-0 flex-col gap-4">
      <h2 ref={titleRef} tabIndex={-1} className="text-h4 focus-visible:outline-2">
        {item ? t.rich("titleEdit", { name: () => <bdi>{item.name}</bdi> }) : t("titleNew")}
      </h2>
      <div ref={alertRef} tabIndex={-1}>
        {refusal ? <Alert tone="error">{message()}</Alert> : null}
      </div>
      <Card className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Field
          label={e("name")}
          hint={e("nameHint")}
          error={error("name") ? e("nameRequired") : undefined}
          required
        >
          <Input
            value={form.name}
            maxLength={NAME_MAX}
            disabled={locked}
            onChange={(event) => change({ name: event.target.value })}
          />
        </Field>
        <Field label={t("time")} error={error("time") ? e("timeRequired") : undefined} required>
          <Input
            type="time"
            value={form.time}
            disabled={locked}
            onChange={(event) => change({ time: event.target.value })}
          />
        </Field>
      </Card>
      <Card>
        <fieldset
          disabled={locked}
          data-invalid={error("weekdays") || undefined}
          aria-describedby={error("weekdays") ? "recurring-days-error" : undefined}
          className="flex min-w-0 flex-col gap-3"
        >
          <legend className="mb-3 text-h4">{t("days")}</legend>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
            {WEEKDAYS.map((day) => (
              <Checkbox
                key={day}
                className="min-h-11 justify-center"
                label={days(`${day}`)}
                checked={form.weekdays.includes(day)}
                onChange={() => change({ weekdays: toggle(form.weekdays, day) })}
              />
            ))}
          </div>
          <Button
            variant="secondary"
            className="self-start"
            onClick={() => change({ weekdays: [...WEEKDAYS] })}
          >
            {everyDay}
          </Button>
          {error("weekdays") ? (
            <p id="recurring-days-error" className="text-sm font-medium text-danger">
              {t("daysRequired")}
            </p>
          ) : null}
        </fieldset>
      </Card>
      <Card>
        <fieldset
          disabled={locked}
          data-invalid={error("merchants") || undefined}
          aria-describedby={error("merchants") ? "recurring-merchants-error" : undefined}
          className="flex min-w-0 flex-col gap-3"
        >
          <legend className="mb-3 text-h4">{t("merchants")}</legend>
          <Input
            type="search"
            aria-label={t("search")}
            placeholder={t("search")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <p className="text-sm text-muted" aria-live="polite">
            {t.rich("chosen", {
              count: form.company_ids.length,
              n: (chunks) => <Ltr>{chunks}</Ltr>,
            })}
          </p>
          {merchants.answer === null ? (
            <Loading>{t("loadingMerchants")}</Loading>
          ) : merchants.answer.status !== "ok" ? (
            <ReadError
              message={t("merchantsError")}
              retry={r("retry")}
              onRetry={merchants.reload}
            />
          ) : null}
          {shown.length > 0 ? (
            <ul className="grid max-h-72 gap-x-4 overflow-y-auto p-1 sm:grid-cols-2">
              {shown.map((merchant) => {
                const on = form.company_ids.includes(merchant.company_id);
                return (
                  <li key={merchant.company_id}>
                    <Checkbox
                      className="min-h-11 justify-center"
                      label={<bdi>{merchant.name}</bdi>}
                      checked={on}
                      disabled={!on && full}
                      onChange={() =>
                        change({ company_ids: toggle(form.company_ids, merchant.company_id) })
                      }
                    />
                  </li>
                );
              })}
            </ul>
          ) : merchants.answer?.status === "ok" ? (
            <p className="text-sm text-muted">{t(options.length ? "noMatch" : "noMerchants")}</p>
          ) : null}
          {error("merchants") ? (
            <p id="recurring-merchants-error" className="text-sm font-medium text-danger">
              {t("merchantsRequired")}
            </p>
          ) : null}
        </fieldset>
      </Card>
      <div className="flex flex-wrap gap-2">
        <Button disabled={sending} onClick={() => void send()}>
          {sending ? e("saving") : attempt ? e("resend") : item ? e("save") : t("create")}
        </Button>
        <Button
          variant="ghost"
          disabled={sending}
          onClick={() => (dirty ? setLeaving(() => onClose) : onClose())}
        >
          {e("cancel")}
        </Button>
      </div>
      <ConfirmDialog
        open={leaving !== null}
        title={r("leave.title")}
        confirm={r("leave.confirm")}
        cancel={r("leave.keep")}
        sending={r("leave.confirm")}
        busy={false}
        error={null}
        onConfirm={() => {
          const go = leaving;
          setLeaving(null);
          onClose();
          go?.();
        }}
        onClose={() => setLeaving(null)}
      >
        <p>{t("leaveText")}</p>
      </ConfirmDialog>
    </div>
  );
}
