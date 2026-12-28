"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Checkbox, Dialog, Field, Input, Ltr, Textarea } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import type { createDocumentKeys } from "@/lib/documents";
import { fetchExpenses, type FleetExpense } from "@/lib/expenses";
import type { FleetErrors } from "@/lib/fleet-write";
import {
  EMPTY_PURCHASE,
  createPurchase,
  expenseIsFree,
  fetchPurchase,
  purchaseAmount,
  purchaseBody,
  purchaseChanges,
  purchaseForm,
  updatePurchase,
  type CoveredExpense,
  type Purchase,
  type PurchaseForm,
} from "@/lib/purchases";
import { FormDialog, useFieldError, useFleetWrite } from "../fleet/form-dialog";
import { DateOnly, Money, Name, ltrNumber } from "../format";
import { useSession } from "../session";
import { ReceiptPicker, useReceipt } from "../fleet/receipt";
import { PurchaseFiles } from "./purchase-files";

type Offered = { items: FleetExpense[]; next: string | null };

/** The fleet expenses no purchase covers, newest first, page by page. `reload` starts again from the first page. */
function useUncovered() {
  const { client, reload: reloadSession } = useSession();
  const [offered, setOffered] = useState<Offered | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The last read asked: the answer of an earlier one is dropped. */
  const last = useRef(0);

  const read = useCallback(
    async (from: Offered): Promise<Offered | null> => {
      const asked = ++last.current;
      setBusy(true);
      setFailed(false);
      const page = await fetchExpenses(client, { purchase: "missing" }, from.next ?? undefined);
      if (asked !== last.current) return null;
      setBusy(false);
      if (page.status !== "ok") {
        if (page.status === "unauthorized") reloadSession();
        setFailed(true);
        return null;
      }
      const known = new Set(from.items.map((e) => e.id));
      const made = {
        items: [...from.items, ...page.items.filter((e) => !known.has(e.id))],
        next: page.nextCursor,
      };
      setOffered(made);
      return made;
    },
    [client, reloadSession],
  );
  const reload = useCallback(() => read({ items: [], next: null }), [read]);
  useEffect(() => {
    void Promise.resolve().then(() => reload());
  }, [reload]);
  const more = () => (offered ? read(offered) : reload());
  return { offered, failed, busy, reload, more };
}

/** Add or correct a purchase (the accountant only). */
export function PurchaseDialog({
  item,
  suppliers,
  keys,
  onClose,
  onCreated,
  onSaved,
}: {
  item: Purchase | null;
  suppliers: string[];
  keys: ReturnType<typeof createDocumentKeys>;
  /** `lost`: a creation whose answer never came, so the list is read again in sight. */
  onClose: (stale: boolean, lost: boolean) => void;
  /** The purchase is stored; its file is still to be sent. */
  onCreated: () => void;
  onSaved: (what: "added" | "addedWithoutFile" | "addedCheckFile" | "saved") => void;
}) {
  const t = useTranslations("backoffice.purchases");
  const actions = useTranslations("backoffice.fleet.actions");
  const sending = useTranslations("backoffice.fleet.expenses");
  const kinds = useTranslations("backoffice.documents.kinds");
  const locale = useLocale() as Locale;
  const receipt = useReceipt("purchase_document");
  /** Added, and its file did not arrive: the dialog stays on the file, and the purchase is never created a second time. */
  const [created, setCreated] = useState<Purchase | null>(null);
  const [today] = useState(() => todayTunis());
  const [form, setForm] = useState<PurchaseForm>(() =>
    item ? purchaseForm(item, locale) : { ...EMPTY_PURCHASE, bought_on: today },
  );
  /** The expenses the purchase covers on the server. */
  const [covered, setCovered] = useState<CoveredExpense[]>(item?.expenses ?? []);
  const [ticked, setTicked] = useState<ReadonlyMap<string, CoveredExpense>>(
    () => new Map(covered.map((e) => [e.id, e])),
  );
  /** Those ticked or unticked here: only they are sent, so what a colleague adds or removes meanwhile stays. */
  const toggled = useRef(new Set<string>());
  const uncovered = useUncovered();
  /** The re-read after a refusal: null when none is owed. */
  const [checking, setChecking] = useState<"busy" | "failed" | null>(null);
  const turns = useRef(0);
  const write = useFleetWrite();
  const locked = !item && write.unsure;
  const said = useFieldError(write.errors);
  const listId = useId();
  /** A correction whose answer was lost may be saved: from then on every field is sent, one put back too. */
  const unsure = useRef(false);
  const change = (next: Partial<PurchaseForm>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };
  const tick = (expense: CoveredExpense, on: boolean) => {
    toggled.current.add(expense.id);
    setTicked((before) => {
      const next = new Map(before);
      if (on) next.set(expense.id, expense);
      else next.delete(expense.id);
      return next;
    });
    write.clear();
  };

  /** An expense was taken or removed since the list was read: read again and untick what is no longer free. */
  async function readAgain() {
    const turn = ++turns.current;
    setChecking("busy");
    const [fresh, offered] = await Promise.all([
      item ? fetchPurchase(write.client, item.id) : null,
      uncovered.reload(),
    ]);
    // A second refusal has started another one.
    if (turn !== turns.current) return;
    if (!offered || (item && !fresh)) return setChecking("failed");
    const now = fresh?.expenses ?? [];
    const own = new Set(now.map((e) => e.id));
    const free = new Set(offered.items.map((e) => e.id));
    const doubtful = [...ticked.keys()].filter((id) => !own.has(id) && !free.has(id));
    const answers = await Promise.all(doubtful.map((id) => expenseIsFree(write.client, id)));
    if (turn !== turns.current) return;
    if (answers.includes(null)) return setChecking("failed");
    const was = new Set(covered.map((e) => e.id));
    // Only what is known to be gone, or let go by a colleague: a tick made during this read stays.
    const gone = new Set(doubtful.filter((_, i) => !answers[i]));
    for (const id of was) if (!own.has(id) && !toggled.current.has(id)) gone.add(id);
    setCovered(now);
    setTicked((before) => {
      const next = new Map([...before].filter(([id]) => !gone.has(id)));
      // A colleague's
      for (const e of now) if (!was.has(e.id) && !toggled.current.has(e.id)) next.set(e.id, e);
      return next;
    });
    setChecking(null);
  }

  async function sendFile(id: string) {
    if (await receipt.send(id)) onSaved("added");
  }

  async function submit(incomplete: FleetErrors) {
    if (created) return sendFile(created.id);
    const isCovered = (id: string) => covered.some((e) => e.id === id);
    const touched = [...toggled.current];
    const added = item
      ? touched.filter((id) => ticked.has(id) && (unsure.current || !isCovered(id)))
      : [...ticked.keys()];
    const removed = touched.filter((id) => !ticked.has(id) && (unsure.current || isCovered(id)));
    const made = purchaseBody(form, added, locale, today);
    if ("errors" in made || Object.keys(incomplete).length)
      return write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
    // A refused file is said under it, and nothing is sent.
    if (receipt.refused) return;
    const changes = item ? purchaseChanges(item, made.body, removed, unsure.current) : null;
    if (item && changes === null) return onClose(write.stale.current, false);
    const fingerprint = JSON.stringify(made.body);
    let refused: string | undefined;
    const answer = await write.run(async (client) => {
      const sent = item
        ? await updatePurchase(client, item.id, changes!)
        : await createPurchase(client, made.body, keys.forAttempt(fingerprint));
      if (sent.status === "refused") refused = sent.errors.expense_ids;
      return sent;
    });
    if (!answer) return;
    if (!("failed" in answer)) {
      keys.done(fingerprint);
      if (item) return onSaved("saved");
      if (!receipt.file) return onSaved("added");
      setCreated(answer.item);
      onCreated();
      return sendFile(answer.item.id);
    }
    if (answer.failed === "unsure") unsure.current = true;
    // A refusal ends the attempt; after a lost answer the same content keeps its key.
    if (answer.failed !== "refused") return;
    keys.done(fingerprint);
    if (refused === "expenseTaken" || refused === "expenseNotFound") await readAgain();
  }

  // The ones covered first, then those nobody covers; one ticked on a page no longer loaded stays in sight.
  const free = (uncovered.offered?.items ?? []).filter((e) => !covered.some((c) => c.id === e.id));
  const rows: CoveredExpense[] = [
    ...[...covered].reverse(),
    ...[...ticked.values()].filter((e) => ![...covered, ...free].some((o) => o.id === e.id)),
    ...free,
  ];
  const listFailed = checking === "failed" || uncovered.failed;
  const listBusy = checking === "busy" || uncovered.busy;
  const sum = [...ticked.values()].reduce((total, e) => total + e.amount_millimes, 0);
  const amount = purchaseAmount(form.amount_millimes, locale);
  const expensesError = said("expense_ids");
  return (
    <FormDialog
      title={created ? t("attachTitle") : t(item ? "editTitle" : "add")}
      submit={created ? t("retrySend") : actions(item ? "save" : "add")}
      sending={receipt.busy ? sending("sendingFile") : actions("sending")}
      cancel={created ? t("skip") : actions("cancel")}
      busy={write.busy || receipt.busy}
      locked={locked}
      wide={!created}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() =>
        created
          ? onSaved(receipt.unsure ? "addedCheckFile" : "addedWithoutFile")
          : onClose(write.stale.current, locked)
      }
    >
      {created ? (
        <>
          {receipt.busy ? null : (
            <Alert tone="warning">{t(receipt.unsure ? "savedUnsure" : "savedNotSent")}</Alert>
          )}
          <p className="text-ink">
            <Name>{created.supplier}</Name> · <Money millimes={created.amount_millimes} />
          </p>
          <ReceiptPicker receipt={receipt} label={kinds("purchase_document")} required />
        </>
      ) : (
        <>
          <div className="grid items-start gap-4 sm:grid-cols-2">
            <Field label={t("supplier")} required error={said("supplier")}>
              <Input
                dir="auto"
                autoComplete="off"
                maxLength={80}
                list={listId}
                value={form.supplier}
                onChange={(e) => change({ supplier: e.target.value })}
              />
            </Field>
            <datalist id={listId}>
              {suppliers.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <Field
              label={t("reference")}
              error={
                write.errors.reference === "referenceTaken"
                  ? t("referenceTaken")
                  : said("reference")
              }
            >
              <Input
                dir="ltr"
                autoComplete="off"
                maxLength={60}
                value={form.reference}
                onChange={(e) => change({ reference: e.target.value })}
              />
            </Field>
            <Field label={t("day")} required error={said("bought_on")}>
              <Input
                type="date"
                name="bought_on"
                max={today}
                dir="ltr"
                value={form.bought_on}
                onChange={(e) => change({ bought_on: e.target.value })}
              />
            </Field>
            <Field label={t("amount")} required error={said("amount_millimes")}>
              <Input
                inputMode="decimal"
                dir="ltr"
                autoComplete="off"
                value={form.amount_millimes}
                onChange={(e) => change({ amount_millimes: e.target.value })}
              />
            </Field>
            <Field label={t("note")} error={said("note")} className="sm:col-span-2">
              <Textarea
                rows={2}
                dir="auto"
                maxLength={500}
                value={form.note}
                onChange={(e) => change({ note: e.target.value })}
              />
            </Field>
            {item ? null : (
              <div className="sm:col-span-2">
                <ReceiptPicker
                  receipt={receipt}
                  label={kinds("purchase_document")}
                  required={false}
                />
              </div>
            )}
          </div>
          <fieldset
            tabIndex={-1}
            aria-invalid={expensesError ? true : undefined}
            aria-describedby={expensesError ? `${listId}-error` : undefined}
            className="flex min-w-0 flex-col gap-2"
          >
            <legend className="mb-1 text-sm font-semibold text-ink">{t("expenses")}</legend>
            {expensesError ? (
              <p id={`${listId}-error`} className="text-2xs font-medium text-danger">
                {expensesError}
              </p>
            ) : null}
            {rows.length ? (
              <ul className="max-h-64 overflow-y-auto rounded-lg border border-line">
                {rows.map((e) => (
                  <li key={e.id} className="border-b border-line px-3 py-2.5 last:border-b-0">
                    <Checkbox
                      checked={ticked.has(e.id)}
                      onChange={(event) => tick(e, event.target.checked)}
                      label={<ExpenseLine expense={e} />}
                      className="[&_label>span]:min-w-0 [&_label>span]:flex-1"
                    />
                  </li>
                ))}
              </ul>
            ) : uncovered.offered ? (
              <p className="text-muted">{t("noExpenses")}</p>
            ) : null}
            {listFailed ? (
              <Alert tone="error">{t("expensesError")}</Alert>
            ) : listBusy ? (
              <p className="text-muted">{t("loadingExpenses")}</p>
            ) : null}
            {listFailed || uncovered.offered?.next ? (
              <Button
                size="sm"
                variant="secondary"
                className="self-start"
                disabled={listBusy}
                onClick={() => void (checking === "failed" ? readAgain() : uncovered.more())}
              >
                {t(listFailed ? "retry" : "moreExpenses")}
              </Button>
            ) : null}
            <p
              className="flex flex-wrap items-baseline justify-between gap-x-4"
              data-testid="ticked"
            >
              <span className="text-muted">
                {t.rich("ticked", { count: ticked.size, n: ltrNumber })}
              </span>
              <span className="font-semibold text-ink tabular-nums">
                <Money millimes={sum} />
              </span>
            </p>
            {amount !== null && sum > amount ? <Alert tone="warning">{t("over")}</Alert> : null}
          </fieldset>
        </>
      )}
    </FormDialog>
  );
}

/** One fleet expense: its kind and amount, then its day, vehicle and supplier. */
function ExpenseLine({ expense }: { expense: CoveredExpense }) {
  const t = useTranslations("backoffice.fleet.expenses");
  const vehicle = expense.vehicle;
  return (
    <span className="flex min-w-0 flex-col">
      <span className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium text-ink">{t(`categories.${expense.category}`)}</span>
        <span className="whitespace-nowrap text-ink tabular-nums">
          <Money millimes={expense.amount_millimes} />
        </span>
      </span>
      <span className="flex flex-wrap gap-x-2 text-2xs break-words text-muted">
        <span className="whitespace-nowrap">
          <DateOnly value={expense.spent_on} style="mediumDate" />
        </span>
        {vehicle?.plate ? (
          <Ltr mono className="whitespace-nowrap">
            {vehicle.plate}
          </Ltr>
        ) : vehicle?.name ? (
          <Name>{vehicle.name}</Name>
        ) : null}
        {expense.supplier ? <Name>{expense.supplier}</Name> : null}
      </span>
    </span>
  );
}

/** The same record, to read: for the other roles, and for a closed month. */
export function PurchaseView({ item, onClose }: { item: Purchase; onClose: () => void }) {
  const t = useTranslations("backoffice.purchases");
  const facts = [
    [t("supplier"), <Name key="s">{item.supplier}</Name>],
    [t("reference"), item.reference ? <Ltr key="r">{item.reference}</Ltr> : "–"],
    [t("day"), <DateOnly key="d" value={item.bought_on} style="mediumDate" />],
    [t("amount"), <Money key="a" millimes={item.amount_millimes} />],
    [t("note"), item.note ? <bdi key="n">{item.note}</bdi> : "–"],
    [t("enteredBy"), <Name key="e">{item.entered_by.name}</Name>],
  ] as const;
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={t("viewTitle")}
      actions={
        <Button type="submit" variant="ghost" autoFocus>
          {t("close")}
        </Button>
      }
    >
      <div className="flex flex-col gap-4 py-1 text-start">
        {item.editable ? null : <Alert tone="info">{t("closedText")}</Alert>}
        <dl className="grid gap-3 sm:grid-cols-2">
          {facts.map(([label, value]) => (
            <div key={label} className="min-w-0 break-words">
              <dt className="text-2xs text-muted">{label}</dt>
              <dd className="text-ink">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold text-ink">{t("expenses")}</h3>
          {item.expenses.length ? (
            <ul className="rounded-lg border border-line">
              {item.expenses.map((e) => (
                <li key={e.id} className="border-b border-line px-3 py-2.5 last:border-b-0">
                  <ExpenseLine expense={e} />
                </li>
              ))}
            </ul>
          ) : (
            <p>{t("noneCovered")}</p>
          )}
          {item.expenses.length ? (
            <p className="flex flex-wrap items-baseline justify-between gap-x-4">
              <span>{t("columns.fleet")}</span>
              <span className="font-semibold text-ink tabular-nums">
                <Money millimes={item.expenses_total_millimes} />
              </span>
            </p>
          ) : null}
          {item.expenses_total_millimes > item.amount_millimes ? (
            <Alert tone="warning">{t("overRead")}</Alert>
          ) : null}
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold text-ink">{t("columns.files")}</h3>
          {item.documents.length ? <PurchaseFiles files={item.documents} /> : <p>–</p>}
        </div>
      </div>
    </Dialog>
  );
}
