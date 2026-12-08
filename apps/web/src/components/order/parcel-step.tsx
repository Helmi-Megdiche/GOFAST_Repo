"use client";

import { useEffect, type ReactNode } from "react";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Checkbox, Field, Icon, Input, RadioCard } from "@fastgo/ui";
import { Money } from "@/components/money";
import { type ParcelTypeCode, millimesInputText, parseMillimes } from "@fastgo/domain";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import type { OrderDraft } from "@/lib/order/draft";
import { parcelSchema, parseCount } from "@/lib/order/schemas";
import { missingOptions, type OptionState } from "@/lib/order/funnel";
import { StepBusy } from "./busy";
import { PricePending, PriceProvisional } from "./price-aside";
import { useCatalog } from "./use-catalog";
import { useOrderStep } from "./use-order-step";

const TYPES: ParcelTypeCode[] = ["document", "small", "medium", "large"];

/** The form keeps the typed text; the draft keeps millimes, parsed in the language typed in. */
type Values = Omit<OrderDraft["parcel"], "declaredValueMillimes" | "weights"> & {
  declaredValue: string;
  weights: (string | undefined)[];
};

function parcelOf(values: Partial<Values>, locale: Locale, current: OrderDraft["parcel"]) {
  const declared = parseMillimes(values.declaredValue ?? "", locale);
  // One weight per parcel. While the count is not a valid number the saved weights are kept.
  const n = parseCount(values.count ?? "");
  const weights =
    n == null ? current.weights : Array.from({ length: n }, (_, i) => values.weights?.[i] ?? "");
  return {
    type: values.type ?? null,
    count: values.count ?? "",
    weights,
    content: values.content ?? "",
    // Text that does not parse (yet) leaves the last valid amount but marks it unreadable: Continue
    // refuses it, and the step guard and the order request refuse the marked draft (final review I2).
    declaredValueMillimes: declared.ok ? declared.millimes : current.declaredValueMillimes,
    declaredValueInvalid: !declared.ok,
    fragile: values.fragile === true,
    packaging: values.packaging === true,
  };
}

/** W13: what we deliver (CMD-01). */
export function ParcelStep({ heading }: { heading: ReactNode }) {
  const step = useOrderStep("parcel");
  const zone = step.draft?.recipient.address.zone;
  return (
    <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-4">
        {heading}
        {step.draft ? (
          <ParcelForm
            key={step.draft.idempotencyKey}
            draft={step.draft}
            save={step.save}
            goTo={step.goTo}
          />
        ) : (
          <StepBusy />
        )}
      </div>
      {zone?.status === "in-zone" ? <PriceProvisional zone={zone.zone} /> : <PricePending />}
    </div>
  );
}

function ParcelForm({
  draft,
  save,
  goTo,
}: { draft: OrderDraft } & Pick<ReturnType<typeof useOrderStep>, "save" | "goTo">) {
  const t = useTranslations("order.parcel");
  const s = useTranslations("order.service");
  const c = useTranslations("cmd");
  const locale = useLocale() as Locale;
  const message = useErrorMessage();

  const { register, handleSubmit, control, subscribe, setFocus, formState } = useForm<Values>({
    resolver: zodResolver(parcelSchema(locale)),
    defaultValues: {
      type: draft.parcel.type,
      count: draft.parcel.count,
      weights: draft.parcel.weights,
      content: draft.parcel.content,
      declaredValue: millimesInputText(draft.parcel.declaredValueMillimes ?? null, locale),
      fragile: draft.parcel.fragile,
      packaging: draft.parcel.packaging,
    },
  });
  const { errors } = formState;
  const declared = parseMillimes(useWatch({ control, name: "declaredValue" }) ?? "", locale);
  // One weight field per parcel (the count is the list length, 1 to 10).
  const parcelCount = parseCount(useWatch({ control, name: "count" }) ?? "") ?? 0;
  const options = missingOptions(useCatalog().catalog, {
    fragile: useWatch({ control, name: "fragile" }),
    packaging: useWatch({ control, name: "packaging" }),
  });
  // "Not available" is part of the box's name when it cannot be ticked, its error when it is.
  const option = (name: "fragile" | "packaging", state: OptionState) => ({
    id: `parcel-${name}`,
    disabled: state === "disabled",
    error: state === "blocking" ? s("notAvailable") : undefined,
    label:
      state === "disabled" ? (
        <>
          {t(name)} <span className="block text-2xs text-muted">{s("notAvailable")}</span>
        </>
      ) : (
        t(name)
      ),
  });

  useEffect(() => {
    return subscribe({
      formState: { values: true },
      callback: ({ values }) => {
        save((current) => ({ ...current, parcel: parcelOf(values, locale, current.parcel) }));
      },
    });
  }, [subscribe, save, locale]);

  const onSubmit = handleSubmit((values) => {
    const blocked = (["fragile", "packaging"] as const).find(
      (name) => options[name] === "blocking",
    );
    if (blocked) {
      setFocus(blocked);
      return;
    }
    save((current) => ({ ...current, parcel: parcelOf(values, locale, current.parcel) }));
    goTo("service");
  });

  return (
    <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
      <fieldset
        className="flex flex-col gap-2"
        aria-describedby={errors.type ? "parcel-type-error" : undefined}
      >
        <legend className="sr-only">{t("typeLegend")}</legend>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {TYPES.map((type) => (
            <RadioCard
              key={type}
              value={type}
              {...register("type")}
              title={t(`types.${type}.name`)}
              description={t(`types.${type}.hint`)}
            />
          ))}
        </div>
        {errors.type ? (
          <p id="parcel-type-error" className="text-2xs font-medium text-danger">
            {message(errors.type.message)}
          </p>
        ) : null}
      </fieldset>
      <Card className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("count")} error={message(errors.count?.message)} required>
            <Input {...register("count")} inputMode="numeric" dir="ltr" />
          </Field>
          {Array.from({ length: parcelCount }, (_, i) => (
            <Field
              key={i}
              label={parcelCount === 1 ? t("weight") : t("weightN", { n: i + 1 })}
              error={message(errors.weights?.[i]?.message)}
              required
            >
              <Input {...register(`weights.${i}` as const)} inputMode="decimal" dir="ltr" />
            </Field>
          ))}
        </div>
        <Field label={t("content")} error={message(errors.content?.message)} required>
          <Input {...register("content")} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Field label={t("declaredValue")} error={message(errors.declaredValue?.message)}>
              <Input {...register("declaredValue")} inputMode="decimal" dir="ltr" />
            </Field>
            {declared.ok && declared.millimes != null ? (
              <p className="text-2xs text-muted" aria-live="polite">
                {t.rich("declaredValueParsed", {
                  amount: () => <Money millimes={declared.millimes ?? 0} />,
                })}
              </p>
            ) : null}
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-xs font-medium">{t("option")}</legend>
            <Checkbox
              {...register("fragile")}
              {...option("fragile", options.fragile)}
              className="min-h-11 justify-center"
            />
            <Checkbox
              {...register("packaging")}
              {...option("packaging", options.packaging)}
              className="min-h-11 justify-center"
            />
          </fieldset>
        </div>
      </Card>
      <div className="flex flex-wrap-reverse items-center justify-between gap-3">
        <Button
          variant="ghost"
          className="border-transparent text-orange-dark"
          onClick={() => goTo("recipient")}
        >
          {c("back")}
        </Button>
        <Button type="submit" size="lg">
          {c("continue")}
          <Icon name="ar" />
        </Button>
      </div>
    </form>
  );
}
