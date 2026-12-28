"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Dialog, Field, Icon, Input, RadioCard } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import {
  createPromoCode,
  emptyPromoForm,
  MAX_USES,
  maxCost,
  parsePromoForm,
  promoFieldOf,
  type PromoCode,
  type PromoErrors,
  type PromoField,
  type PromoForm,
  type PromoRefusal,
} from "@/lib/promo-codes";
import { Money } from "../format";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";

/** "Nouveau code" (operations and admin): the code is a draft until management approves it. */
export function NewPromoCode({
  onOpen,
  onDone,
  onStale,
}: {
  onOpen: () => void;
  onDone: () => void;
  /** Closed after a refusal or a cut: the list may be out of date. */
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.pricing.promos");
  const f = useTranslations("backoffice.pricing.promos.form");
  const problems = useTranslations("backoffice.pricing.promos.form.problems");
  const refusals = useTranslations("backoffice.pricing.promos.errors");
  const locale = useLocale() as Locale;
  const step = useCreateStepWith<PromoCode, PromoRefusal>((refusal) => refusals(refusal));
  const send = useId();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<PromoForm>(emptyPromoForm);
  const [errors, setErrors] = useState<PromoErrors>({});
  /** A refusal of the server about one field. */
  const [refused, setRefused] = useState<PromoRefusal | null>(null);
  const [attempt, setAttempt] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (attempt > 0) body.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attempt]);

  const reset = () => {
    setForm(emptyPromoForm());
    setErrors({});
    setRefused(null);
  };
  const close = () => {
    const stale = step.error !== null || refused !== null;
    step.setError(null);
    setErrors({});
    setRefused(null);
    // What was typed may be a code already: the next form is new.
    if (step.unsure) reset();
    step.setUnsure(false);
    setOpen(false);
    if (stale) onStale();
  };
  const set = (patch: Partial<PromoForm>) => {
    setForm((now) => ({ ...now, ...patch }));
    setRefused(null);
  };
  const error = (field: PromoField) => {
    const problem = errors[field];
    // Only "count" has a parameter. Latin digits in Arabic, as in the list.
    if (problem)
      return problems(problem, {
        max: new Intl.NumberFormat(locale === "ar" ? "en" : locale).format(MAX_USES),
      });
    return refused && promoFieldOf(refused) === field ? refusals(refused) : undefined;
  };

  async function submit() {
    const parsed = parsePromoForm(form, locale, todayTunis());
    setErrors(parsed.ok ? {} : parsed.errors);
    setRefused(null);
    if (!parsed.ok) return setAttempt((n) => n + 1);
    const done = await step.run(
      JSON.stringify(parsed.body),
      (client, key) => createPromoCode(client, parsed.body, key),
      (refusal) => {
        if (!promoFieldOf(refusal)) return;
        // Said on the field, not a second time under the form.
        step.setError(null);
        setRefused(refusal);
        setAttempt((n) => n + 1);
      },
    );
    if (!done) return;
    reset();
    step.setError(null);
    setOpen(false);
    onDone();
  }

  const cost = maxCost(form, locale);
  const number = (field: "percent" | "maxUses" | "perCustomer", label: string) => (
    <Field label={label} required error={error(field)}>
      <Input
        dir="ltr"
        inputMode="numeric"
        autoComplete="off"
        value={form[field]}
        onChange={(e) => set({ [field]: e.target.value })}
      />
    </Field>
  );
  const money = (field: "ceiling" | "amount") => (
    <Field label={f(field)} required error={error(field)}>
      <Input
        dir="ltr"
        inputMode="decimal"
        autoComplete="off"
        value={form[field]}
        onChange={(e) => set({ [field]: e.target.value })}
      />
    </Field>
  );
  const date = (field: "startsOn" | "endsOn") => (
    <Field label={f(field)} required error={error(field)}>
      <Input
        type="date"
        dir="ltr"
        min={todayTunis()}
        value={form[field]}
        onChange={(e) => set({ [field]: e.target.value })}
      />
    </Field>
  );
  return (
    <>
      <Button
        onClick={() => {
          onOpen();
          setOpen(true);
        }}
      >
        <Icon name="plus" size="sm" />
        {t("new")}
      </Button>
      <Dialog
        open={open}
        onClose={() => {
          if (open) close();
        }}
        locked={step.busy}
        title={f("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={step.busy}>
              {t("cancel")}
            </Button>
            <Button
              id={send}
              onClick={() => void submit()}
              disabled={step.busy}
              aria-busy={step.busy}
            >
              {step.busy ? t("sending") : f("submit")}
            </Button>
          </>
        }
      >
        {open ? (
          <StepFields step={step} send={send}>
            <div ref={body} className="flex flex-col gap-4 text-start">
              <p>{t("applies")}</p>
              <p>{t("noContract")}</p>
              <Field label={f("code")} required hint={f("codeHint")} error={error("code")}>
                <Input
                  dir="ltr"
                  autoComplete="off"
                  autoCapitalize="characters"
                  maxLength={40}
                  value={form.code}
                  onChange={(e) => set({ code: e.target.value })}
                />
              </Field>
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 text-xs font-medium text-ink">{f("kind")}</legend>
                {(["percent", "amount"] as const).map((kind) => (
                  <RadioCard
                    key={kind}
                    name="promo-kind"
                    value={kind}
                    checked={form.kind === kind}
                    onChange={() => {
                      set({ kind });
                      setErrors({});
                    }}
                    title={f(kind === "percent" ? "kindPercent" : "kindAmount")}
                  />
                ))}
              </fieldset>
              {form.kind === "percent" ? (
                <>
                  {number("percent", f("percent"))}
                  {money("ceiling")}
                </>
              ) : (
                money("amount")
              )}
              {date("startsOn")}
              {date("endsOn")}
              {number("maxUses", f("maxUses"))}
              {number("perCustomer", f("perCustomer"))}
              <p role="status" className="font-semibold text-ink">
                {cost === null
                  ? null
                  : f.rich("maxCost", { amount: () => <Money millimes={cost} /> })}
              </p>
              {step.error ? <Alert tone="error">{step.error}</Alert> : null}
            </div>
          </StepFields>
        ) : null}
      </Dialog>
    </>
  );
}
