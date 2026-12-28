"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { EXPENSE_CATEGORIES, expenseNeedsVehicle, type FleetExpenseCategory } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Alert, Field, Input, Select, Textarea } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import type { createDocumentKeys } from "@/lib/documents";
import {
  createExpense,
  expenseBody,
  expenseForm,
  updateExpense,
  EMPTY_EXPENSE,
  type ExpenseChange,
  type ExpenseForm,
  type FleetExpense,
} from "@/lib/expenses";
import { changedFields, type FleetErrors } from "@/lib/fleet-write";
import { PAYMENT_METHODS, type PaymentMethod } from "@/lib/payments-filters";
import type { Vehicle } from "@/lib/vehicles";
import { Money } from "../format";
import { FormDialog, useFieldError, useFleetWrite } from "./form-dialog";
import { VehicleOptions } from "./parts";
import { ReceiptPicker, useReceipt } from "./receipt";

export type ExpenseSaved = "added" | "addedWithoutReceipt" | "addedCheckReceipt" | "saved";

/**
 * Add (with an optional receipt) or correct an expense. The expense is created first, then the receipt is sent. When the receipt does not
 * arrive, the dialog stays on the receipt: the expense exists and is never created a second time.
 */
export function ExpenseDialog({
  item,
  vehicles,
  vehicleId,
  keys,
  onClose,
  onCreated,
  onSaved,
}: {
  item: FleetExpense | null;
  vehicles: Vehicle[] | null;
  /** The vehicle filtered on: proposed for a new one. */
  vehicleId: string;
  keys: ReturnType<typeof createDocumentKeys>;
  /** `lost`: a creation whose answer never came, so the list is read again in sight. */
  onClose: (stale: boolean, lost: boolean) => void;
  /** The expense is stored; its receipt is still to be sent. */
  onCreated: () => void;
  onSaved: (what: ExpenseSaved) => void;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const actions = useTranslations("backoffice.fleet.actions");
  const methods = useTranslations("backoffice.payments.methods");
  const locale = useLocale() as Locale;
  const [today] = useState(() => todayTunis());
  const [form, setForm] = useState<ExpenseForm>(() =>
    item ? expenseForm(item, locale) : { ...EMPTY_EXPENSE, spent_on: today, vehicle_id: vehicleId },
  );
  const [created, setCreated] = useState<FleetExpense | null>(null);
  const write = useFleetWrite();
  const locked = !item && write.unsure;
  const said = useFieldError(write.errors);
  const receipt = useReceipt("expense_receipt");
  const change = (next: Partial<ExpenseForm>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };

  async function sendReceipt(id: string) {
    if (await receipt.send(id)) onSaved("added");
  }

  async function submit(incomplete: FleetErrors) {
    if (created) return sendReceipt(created.id);
    const made = expenseBody(form, locale, today);
    if ("errors" in made || Object.keys(incomplete).length)
      return write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
    // A refused file is said under it, and nothing is sent.
    if (receipt.refused) return;
    if (item) {
      const before = expenseBody(expenseForm(item, locale), locale, today);
      const changes = changedFields<ExpenseChange>("body" in before ? before.body : {}, made.body);
      if (changes === null) return onClose(false, false);
      const answer = await write.run((client) => updateExpense(client, item.id, changes));
      if (answer && !("failed" in answer)) onSaved("saved");
      return;
    }
    const fingerprint = JSON.stringify(made.body);
    const answer = await write.run((client) =>
      createExpense(client, made.body, keys.forAttempt(fingerprint)),
    );
    if (!answer) return;
    if ("failed" in answer) {
      if (answer.failed === "refused") keys.done(fingerprint);
      return;
    }
    keys.done(fingerprint);
    if (!receipt.file) return onSaved("addedWithoutReceipt");
    setCreated(answer.item);
    onCreated();
    await sendReceipt(answer.item.id);
  }

  const busy = write.busy || receipt.busy;
  const needsVehicle = form.category !== "" && expenseNeedsVehicle(form.category);
  return (
    <FormDialog
      title={created ? t("receiptTitle") : t(item ? "editTitle" : "add")}
      submit={created ? t("retrySend") : actions(item ? "save" : "add")}
      sending={receipt.busy ? t("sendingFile") : actions("sending")}
      cancel={created ? t("skip") : actions("cancel")}
      busy={busy}
      locked={locked}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() =>
        created
          ? onSaved(receipt.unsure ? "addedCheckReceipt" : "addedWithoutReceipt")
          : onClose(write.stale.current, locked)
      }
      wide={!created}
    >
      {created ? (
        <>
          {receipt.busy ? null : (
            <Alert tone="warning">{t(receipt.unsure ? "savedUnsure" : "savedNotSent")}</Alert>
          )}
          <p className="text-ink">
            {t(`categories.${created.category}`)} · <Money millimes={created.amount_millimes} />
          </p>
          <ReceiptPicker receipt={receipt} label={t("receipt")} required />
        </>
      ) : (
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Field label={t("category")} required error={said("category")}>
            <Select
              value={form.category}
              onChange={(e) => change({ category: e.target.value as FleetExpenseCategory })}
            >
              <option value="" disabled>
                {t("choose")}
              </option>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {t(`categories.${c}`)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("day")} required error={said("spent_on")}>
            <Input
              type="date"
              name="spent_on"
              max={today}
              dir="ltr"
              value={form.spent_on}
              onChange={(e) => change({ spent_on: e.target.value })}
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
          <Field label={t("method")} required error={said("payment_method")}>
            <Select
              value={form.payment_method}
              onChange={(e) => change({ payment_method: e.target.value as PaymentMethod })}
            >
              <option value="" disabled>
                {t("choose")}
              </option>
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {methods(m)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("vehicle")} required={needsVehicle} error={said("vehicle_id")}>
            <Select
              value={form.vehicle_id}
              onChange={(e) => change({ vehicle_id: e.target.value })}
            >
              <option value="" disabled={needsVehicle}>
                {needsVehicle ? t("choose") : t("vehicleNone")}
              </option>
              <VehicleOptions vehicles={vehicles} current={item?.vehicle} />
            </Select>
          </Field>
          <Field label={t("supplier")} error={said("supplier")}>
            <Input
              dir="auto"
              autoComplete="off"
              maxLength={80}
              value={form.supplier}
              onChange={(e) => change({ supplier: e.target.value })}
            />
          </Field>
          {form.category === "fuel" ? (
            <Field label={t("litres")} error={said("fuel_ml")}>
              <Input
                inputMode="decimal"
                dir="ltr"
                autoComplete="off"
                value={form.fuel_ml}
                onChange={(e) => change({ fuel_ml: e.target.value })}
              />
            </Field>
          ) : null}
          {form.vehicle_id ? (
            <Field label={t("mileage")} error={said("mileage_km")}>
              <Input
                inputMode="numeric"
                dir="ltr"
                autoComplete="off"
                value={form.mileage_km}
                onChange={(e) => change({ mileage_km: e.target.value })}
              />
            </Field>
          ) : null}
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
              <ReceiptPicker receipt={receipt} label={t("receipt")} required={false} />
            </div>
          )}
        </div>
      )}
    </FormDialog>
  );
}
