"use client";

import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, Icon, Input, Ltr } from "@fastgo/ui";
import type { OrderDraft } from "@/lib/order/draft";

/** CMD-10: a code is left to right, also inside Arabic. */
export function PromoCodeText({ code }: { code: string }): ReactNode {
  return <Ltr mono>{code}</Ltr>;
}

/** CMD-10 (R205): the code was taken off without being asked for. */
export function PromoNotice({ notice }: { notice: OrderDraft["promoNotice"] }) {
  const t = useTranslations("order.promo.dropped");
  return notice ? <Alert tone="warning">{t(notice)}</Alert> : null;
}

/** The input and its button, as the one control of the Field (which wires id and descriptions). */
function InputWithApply({
  applyLabel,
  busy,
  ...props
}: ComponentPropsWithoutRef<"input"> & { applyLabel: string; busy: boolean }) {
  return (
    <div className="flex gap-2">
      <Input {...props} />
      <Button type="submit" variant="secondary" aria-disabled={busy || undefined}>
        {applyLabel}
      </Button>
    </div>
  );
}

/**
 * W14 "Code promo (facultatif)": one line until it is asked for (O2), then the field with
 * "Appliquer", or the applied code with "Retirer".
 * The page asks the API for a price with the code; it never computes a discount.
 */
export function PromoCodeField({
  applied,
  value,
  error,
  busy,
  onChange,
  onApply,
  onRemove,
}: {
  applied: string | null;
  value: string;
  error: string | undefined;
  busy: boolean;
  onChange: (value: string) => void;
  onApply: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations("order.promo");
  const [open, setOpen] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current) return;
    opened.current = false;
    form.current?.querySelector("input")?.focus();
  }, [open]);

  if (applied)
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-success-light px-3.5 py-2 text-sm text-alert-success">
        <p className="flex items-center gap-2">
          <Icon name="ok" />
          <span>{t.rich("applied", { code: () => <PromoCodeText code={applied} /> })}</span>
        </p>
        <Button
          id="promo-remove"
          variant="secondary"
          size="sm"
          aria-label={t("removeLabel", { code: applied })}
          onClick={() => {
            setOpen(true);
            onRemove();
          }}
        >
          {t("remove")}
        </Button>
      </div>
    );
  if (!open && value === "" && !error)
    return (
      <button
        type="button"
        className="inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-medium text-orange-dark underline-offset-4 hover:underline"
        onClick={() => {
          opened.current = true;
          setOpen(true);
        }}
      >
        <Icon name="plus" size="sm" />
        {t("label")}
      </button>
    );
  return (
    <form
      ref={form}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onApply();
      }}
    >
      <Field label={t("label")} error={error}>
        <InputWithApply
          applyLabel={t("apply")}
          busy={busy}
          name="promo-code"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          maxLength={40}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          dir="ltr"
        />
      </Field>
    </form>
  );
}
