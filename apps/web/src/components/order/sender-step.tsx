"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useController, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Button, Card, Field, Icon, Input, Select } from "@fastgo/ui";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { now } from "@/lib/order/clock";
import { emptyDraft, loadDraft, withSenderPhone, type AddressDraft } from "@/lib/order/draft";
import { clearUnconfirmed, peekUnconfirmed } from "@/lib/order/funnel";
import { senderFormSchema } from "@/lib/order/schemas";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { StepBusy } from "./busy";
import { CancelOrder } from "./cancel-order";
import { PricePending } from "./price-aside";
import { addressDraftFromSaved } from "@/lib/order/saved";
import { AddressField } from "./address-field";
import { PickupPointPicker } from "./pickup-point-picker";
import { SavedAddressPicker } from "./saved-picker";
import { useSlotLabel } from "./slot-label";
import { useOrderStep } from "./use-order-step";

type Values = {
  address: AddressDraft;
  landmark: string;
  name: string;
  phone: string;
  slotId: string;
};

/** W11: where the parcel leaves from (CMD-01, CMD-02). */
export function SenderStep({ heading }: { heading: ReactNode }) {
  const { draft, save, goTo } = useOrderStep("sender");
  return (
    <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-4">
        {heading}
        {draft ? (
          <SenderForm key={draft.idempotencyKey} draft={draft} save={save} goTo={goTo} />
        ) : (
          <StepBusy />
        )}
      </div>
      <PricePending />
    </div>
  );
}

function SenderForm({
  draft,
  save,
  goTo,
}: {
  draft: NonNullable<ReturnType<typeof useOrderStep>["draft"]>;
  save: ReturnType<typeof useOrderStep>["save"];
  goTo: ReturnType<typeof useOrderStep>["goTo"];
}) {
  const t = useTranslations("order.sender");
  const c = useTranslations("cmd");
  const message = useErrorMessage();
  const slotLabel = useSlotLabel();
  const slots = useMemo(() => exampleAvailableSlots(now()), []);
  const savedSlot = slots.find((slot) => slot.id === draft.sender.slot?.id);

  const { control, register, handleSubmit, subscribe, setError, setValue, formState } =
    useForm<Values>({
      resolver: zodResolver(senderFormSchema),
      defaultValues: {
        address: draft.sender.address,
        landmark: draft.sender.address.landmark,
        name: draft.sender.name,
        phone: draft.sender.phone,
        slotId: savedSlot?.id ?? "",
      },
    });
  const { errors } = formState;
  // Registered before the other fields, so on submit the form focuses the address first when it
  // is wrong (react-hook-form focuses the first registered field in error, through field.ref).
  const { field: addressField } = useController({ control, name: "address" });
  const landmark = useWatch({ control, name: "landmark" });
  const addressBox = useRef<HTMLDivElement>(null);

  // A quote refused this address (GH-158): its field says why.
  const [refused] = useState(() => peekUnconfirmed() === "sender");
  useEffect(() => {
    if (!refused) return;
    clearUnconfirmed();
    setError("address", { message: "addressNotConfirmed" });
  }, [refused, setError]);

  // Every change is saved, so a reload or "Enregistrer et quitter" keeps it (CMD-07).
  useEffect(() => {
    return subscribe({
      formState: { values: true },
      callback: ({ values }) => {
        save((current) => {
          const slot = slots.find((item) => item.id === values.slotId) ?? null;
          const next = withSenderPhone(current, values.phone ?? "");
          return {
            ...next,
            sender: {
              ...next.sender,
              address: { ...(values.address as AddressDraft), landmark: values.landmark ?? "" },
              name: values.name ?? "",
              slot,
            },
          };
        });
      },
    });
  }, [subscribe, save, slots]);

  const onSubmit = handleSubmit((values) => {
    const slot = exampleAvailableSlots(now()).find((item) => item.id === values.slotId);
    if (!slot) {
      setError("slotId", { message: "slotPast" });
      return;
    }
    goTo(values.address.zone?.status === "out-of-zone" ? "outOfZone" : "recipient");
  });

  return (
    <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
      <Card className="flex flex-col gap-4">
        <PickupPointPicker
          address={addressField.value}
          landmark={landmark}
          mayPrefill={() => JSON.stringify(loadDraft()?.sender) === JSON.stringify(draft.sender)}
          onFill={(address, mark) => {
            addressField.onChange(address);
            setValue("landmark", mark);
          }}
          onOther={(focus) => {
            addressField.onChange(emptyDraft().sender.address);
            setValue("landmark", "");
            // The address text is the first input of both address fields.
            if (focus) addressBox.current?.querySelector("input")?.focus();
          }}
        />
        <SavedAddressPicker
          onPick={(saved) => {
            // The zone is checked now: an address that left the zone goes to W17 (R201).
            void addressDraftFromSaved(saved.text, saved.landmark, saved.pin).then((address) => {
              addressField.onChange(address);
              setValue("landmark", saved.landmark);
            });
          }}
        />
        <div ref={addressBox}>
          <AddressField
            label={t("address")}
            value={addressField.value}
            onChange={addressField.onChange}
            inputRef={addressField.ref}
            error={errors.address?.message}
            autoComplete="street-address"
          />
        </div>
        <Field label={t("landmark")}>
          <Input {...register("landmark")} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("name")} error={message(errors.name?.message)} required>
            <Input {...register("name")} autoComplete="name" />
          </Field>
          <Field label={t("phone")} error={message(errors.phone?.message)} required>
            <Input
              {...register("phone")}
              type="tel"
              dir="ltr"
              autoComplete="tel"
              placeholder="+216 20 000 000"
            />
          </Field>
        </div>
        <Field
          label={t("slot")}
          hint={t("slotExample")}
          error={message(errors.slotId?.message)}
          required
        >
          <Select {...register("slotId")}>
            <option value="">{t("slotPlaceholder")}</option>
            {slots.map((slot) => (
              <option key={slot.id} value={slot.id}>
                {slotLabel(slot)}
              </option>
            ))}
          </Select>
        </Field>
      </Card>
      <div className="flex flex-wrap-reverse items-center justify-between gap-3">
        <CancelOrder draftKey={draft.idempotencyKey} />
        <Button type="submit" size="lg">
          {c("continue")}
          <Icon name="ar" />
        </Button>
      </div>
    </form>
  );
}
