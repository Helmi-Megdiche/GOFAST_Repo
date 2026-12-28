"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { BILLING_ADDRESS_MAX_LENGTH, TAX_NUMBER_MAX_LENGTH } from "@fastgo/domain";
import { localeLabels, switcherOrder, type Locale } from "@fastgo/i18n";
import { Alert, Button, Dialog, Field, Icon, Input, Select, Textarea } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import {
  createBodyOf,
  createCustomerRecord,
  editFormOf,
  patchOfRecord,
  updateCustomerRecord,
  type CustomerProblems,
  type CustomerRecord,
  type CustomerRefusal,
  type EditCustomerForm,
  type NewCustomerForm,
} from "@/lib/customers";
import { useStepWith, useUnsureText } from "../use-step";

const NO_PROBLEM: CustomerProblems = {
  name: false,
  contactName: false,
  phone: false,
  email: false,
  taxNumber: false,
};
const EMPTY: NewCustomerForm = {
  kind: "individual",
  name: "",
  contactName: "",
  phone: "",
  email: "",
  taxNumber: "",
  billingAddress: "",
  locale: "fr",
};

/** The step of a customer form: the refusals in words, the two "taken" ones kept for their field, and the focus on the first error. */
function useCustomerStep(lost?: string) {
  const t = useTranslations("backoffice.customers.errors");
  const step = useStepWith<CustomerRecord, CustomerRefusal>((refusal) =>
    refusal === "unavailable" && lost ? lost : t(refusal),
  );
  const [problems, setProblems] = useState(NO_PROBLEM);
  const [taken, setTaken] = useState<"phoneTaken" | "emailTaken" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fields = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (attempt > 0) fields.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attempt]);
  const fail = (next: CustomerProblems) => {
    setProblems(next);
    setAttempt((n) => n + 1);
  };
  const onRefused = (refusal: CustomerRefusal) => {
    if (refusal !== "phoneTaken" && refusal !== "emailTaken") return;
    setTaken(refusal);
    setAttempt((n) => n + 1);
  };
  const clear = () => {
    setProblems(NO_PROBLEM);
    setTaken(null);
  };
  const reset = () => {
    clear();
    step.setError(null);
  };
  /** Typing in the phone or the e-mail ends the "already used" message of that field. */
  const retyped = (refusal: "phoneTaken" | "emailTaken") => {
    if (taken !== refusal) return;
    setTaken(null);
    step.setError(null);
  };
  // The ref apart: an object holding it could not be read while rendering.
  return [fields, { ...step, problems, taken, fail, onRefused, clear, reset, retyped, t }] as const;
}

function FormDialog({
  open,
  title,
  submit,
  busy,
  onClose,
  onSubmit,
  children,
}: {
  open: boolean;
  title: string;
  submit: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const t = useTranslations("backoffice.customers.form");
  return (
    <Dialog
      open={open}
      onClose={onClose}
      locked={busy}
      title={title}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={busy}>
            {t("cancel")}
          </Button>
          <Button onClick={onSubmit} disabled={busy} aria-busy={busy}>
            {busy ? t("sending") : submit}
          </Button>
        </>
      }
    >
      {open ? children : null}
    </Dialog>
  );
}

/** PRO-01 FIN-01: what an invoice prints about a company. */
function BillingFields({
  taxNumber,
  billingAddress,
  badTaxNumber,
  onChange,
}: {
  taxNumber: string;
  billingAddress: string;
  badTaxNumber: boolean;
  onChange: (change: { taxNumber?: string; billingAddress?: string }) => void;
}) {
  const t = useTranslations("backoffice.customers.form");
  return (
    <>
      <Field label={t("taxNumber")} error={badTaxNumber ? t("taxNumberInvalid") : undefined}>
        <Input
          dir="ltr"
          autoComplete="off"
          maxLength={TAX_NUMBER_MAX_LENGTH}
          value={taxNumber}
          onChange={(e) => onChange({ taxNumber: e.target.value })}
        />
      </Field>
      <Field label={t("billingAddress")} hint={t("billingHint")}>
        <Textarea
          dir="auto"
          rows={3}
          autoComplete="off"
          maxLength={BILLING_ADDRESS_MAX_LENGTH}
          value={billingAddress}
          onChange={(e) => onChange({ billingAddress: e.target.value })}
        />
      </Field>
    </>
  );
}

/** "Ajouter un client" (DR13). Nothing is sent to the person; the new record opens. `onStale`: closed after a lost answer, so the list may lack it. */
export function NewCustomer({ onStale }: { onStale: () => void }) {
  const t = useTranslations("backoffice.customers");
  const router = useRouter();
  const [fields, step] = useCustomerStep(useUnsureText());
  const lost = useRef(false);
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const set = (change: Partial<NewCustomerForm>) => setForm((f) => ({ ...f, ...change }));
  const merchant = form.kind === "merchant";
  const busy = step.busy || leaving;
  const close = () => {
    setOpen(false);
    setForm(EMPTY);
    step.reset();
    if (lost.current) onStale();
    lost.current = false;
  };
  async function submit() {
    step.reset();
    const made = createBodyOf(form);
    if (!made.ok) return step.fail(made.problems);
    step.clear();
    const done = await step.run(
      JSON.stringify(made.body),
      async (client) => {
        const answer = await createCustomerRecord(client, made.body);
        if (answer.status === "unavailable") lost.current = true;
        return answer;
      },
      step.onRefused,
    );
    if (!done) return;
    setLeaving(true);
    router.push(`/clients/${done.id}`);
  }
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Icon name="plus" size="sm" />
        {t("add")}
      </Button>
      <FormDialog
        open={open}
        title={t("form.createTitle")}
        submit={t("form.create")}
        busy={busy}
        onClose={close}
        onSubmit={() => void submit()}
      >
        <div ref={fields} className="flex flex-col gap-4 text-start">
          <Alert>{t("form.hint")}</Alert>
          <Field label={t("form.kind")}>
            <Select
              value={form.kind}
              onChange={(e) => set({ kind: e.target.value as NewCustomerForm["kind"] })}
            >
              <option value="individual">{t("types.individual")}</option>
              <option value="merchant">{t("types.merchant")}</option>
            </Select>
          </Field>
          <Field
            label={t(merchant ? "form.companyName" : "form.name")}
            required
            error={step.problems.name ? t("form.nameMissing") : undefined}
          >
            <Input
              dir="auto"
              autoComplete="off"
              maxLength={120}
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
          {merchant ? (
            <Field
              label={t("form.contactName")}
              required
              error={step.problems.contactName ? t("form.contactMissing") : undefined}
            >
              <Input
                dir="auto"
                autoComplete="off"
                maxLength={120}
                value={form.contactName}
                onChange={(e) => set({ contactName: e.target.value })}
              />
            </Field>
          ) : null}
          <Field
            label={t("form.phone")}
            required
            error={
              step.problems.phone
                ? t("form.phoneInvalid")
                : step.taken === "phoneTaken"
                  ? step.t("phoneTaken")
                  : undefined
            }
          >
            <Input
              type="tel"
              dir="ltr"
              autoComplete="off"
              value={form.phone}
              onChange={(e) => {
                set({ phone: e.target.value });
                step.retyped("phoneTaken");
              }}
            />
          </Field>
          <Field
            label={t("form.email")}
            error={
              step.problems.email
                ? t("form.emailInvalid")
                : step.taken === "emailTaken"
                  ? step.t("emailTaken")
                  : undefined
            }
          >
            <Input
              type="email"
              dir="ltr"
              autoComplete="off"
              maxLength={254}
              value={form.email}
              onChange={(e) => {
                set({ email: e.target.value });
                step.retyped("emailTaken");
              }}
            />
          </Field>
          {merchant ? (
            <BillingFields
              taxNumber={form.taxNumber}
              billingAddress={form.billingAddress}
              badTaxNumber={step.problems.taxNumber}
              onChange={set}
            />
          ) : null}
          <Field label={t("form.locale")}>
            <Select value={form.locale} onChange={(e) => set({ locale: e.target.value as Locale })}>
              {switcherOrder.map((code) => (
                <option key={code} value={code} lang={code}>
                  {localeLabels[code]}
                </option>
              ))}
            </Select>
          </Field>
          {step.error && !step.taken ? <Alert tone="error">{step.error}</Alert> : null}
        </div>
      </FormDialog>
    </>
  );
}

/**
 * "Modifier" (DR13). Only what changed since the dialog opened is sent, never a locked field. After a 409 the record is read again, so the
 * locks on screen are the current ones.
 */
export function EditCustomer({
  record,
  onSaved,
  onStale,
}: {
  record: CustomerRecord;
  onSaved: (changed: boolean) => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.customers");
  const [fields, step] = useCustomerStep();
  // The record as it was when the dialog opened: null while closed.
  const [opened, setOpened] = useState<CustomerRecord | null>(null);
  const [form, setForm] = useState<EditCustomerForm>(() => editFormOf(record));
  const set = (change: Partial<EditCustomerForm>) => setForm((f) => ({ ...f, ...change }));
  const merchant = record.kind === "merchant";
  const close = () => {
    setOpened(null);
    step.reset();
  };
  async function submit() {
    if (!opened) return;
    step.reset();
    const made = patchOfRecord(
      { ...opened, contact_locked: record.contact_locked, email_locked: record.email_locked },
      form,
    );
    if (!made.ok) return step.fail(made.problems);
    step.clear();
    if (!made.patch) return close();
    const patch = made.patch;
    const done = await step.run(
      JSON.stringify(patch),
      (client) => updateCustomerRecord(client, record.id, patch),
      (refusal) => {
        step.onRefused(refusal);
        if (refusal === "accountActive" || refusal === "closed" || refusal === "noContact")
          onStale();
      },
    );
    if (!done) return;
    close();
    onSaved(true);
  }
  const was = opened ? editFormOf(opened) : form;
  const contactHint = record.contact_locked ? t("form.contactLocked") : undefined;
  return (
    <>
      {record.status === "closed" ? null : (
        <Button
          variant="secondary"
          onClick={() => {
            setForm(editFormOf(record));
            setOpened(record);
            onSaved(false);
          }}
        >
          <Icon name="edit" size="sm" />
          {t("form.edit")}
        </Button>
      )}
      <FormDialog
        open={opened !== null}
        title={t("form.editTitle")}
        submit={t("form.save")}
        busy={step.busy}
        onClose={close}
        onSubmit={() => void submit()}
      >
        <div ref={fields} className="flex flex-col gap-4 text-start">
          <Field
            label={t(merchant ? "form.companyName" : "form.name")}
            required
            error={step.problems.name ? t("form.nameMissing") : undefined}
          >
            <Input
              dir="auto"
              autoComplete="off"
              maxLength={120}
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
          {merchant ? (
            <Field
              label={t("form.contactName")}
              hint={contactHint}
              error={step.problems.contactName ? t("form.contactMissing") : undefined}
            >
              <Input
                dir="auto"
                autoComplete="off"
                maxLength={120}
                disabled={record.contact_locked}
                value={record.contact_locked ? was.contactName : form.contactName}
                onChange={(e) => set({ contactName: e.target.value })}
              />
            </Field>
          ) : null}
          <Field
            label={t("form.phone")}
            hint={contactHint}
            error={
              step.problems.phone
                ? t("form.phoneInvalid")
                : step.taken === "phoneTaken"
                  ? step.t("phoneTaken")
                  : undefined
            }
          >
            <Input
              type="tel"
              dir="ltr"
              autoComplete="off"
              disabled={record.contact_locked}
              value={record.contact_locked ? was.phone : form.phone}
              onChange={(e) => {
                set({ phone: e.target.value });
                step.retyped("phoneTaken");
              }}
            />
          </Field>
          <Field
            label={t("form.email")}
            hint={record.email_locked ? t("form.emailLocked") : undefined}
            error={
              step.problems.email
                ? t("form.emailInvalid")
                : step.taken === "emailTaken"
                  ? step.t("emailTaken")
                  : undefined
            }
          >
            <Input
              type="email"
              dir="ltr"
              autoComplete="off"
              maxLength={254}
              disabled={record.email_locked}
              value={record.email_locked ? was.email : form.email}
              onChange={(e) => {
                set({ email: e.target.value });
                step.retyped("emailTaken");
              }}
            />
          </Field>
          {merchant ? (
            <BillingFields
              taxNumber={form.taxNumber}
              billingAddress={form.billingAddress}
              badTaxNumber={step.problems.taxNumber}
              onChange={set}
            />
          ) : null}
          {step.error && !step.taken ? <Alert tone="error">{step.error}</Alert> : null}
        </div>
      </FormDialog>
    </>
  );
}
