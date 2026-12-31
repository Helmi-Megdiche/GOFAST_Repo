"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useController, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Field, Input, Select } from "@fastgo/ui";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { pricingPort } from "@/lib/data";
import { now } from "@/lib/order/clock";
import {
  contactMark,
  emptyDraft,
  loadDraft,
  withSenderPhone,
  type AddressDraft,
} from "@/lib/order/draft";
import { clearUnconfirmed, peekUnconfirmed } from "@/lib/order/funnel";
import { senderFormSchema } from "@/lib/order/schemas";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { StepBusy } from "./busy";
import { CancelOrder } from "./cancel-order";
import { PricePending, PriceProvisional } from "./price-aside";
import { addressDraftFromSaved } from "@/lib/order/saved";
import { AddressField } from "./address-field";
import { PickupPointPicker } from "./pickup-point-picker";
import { SenderContact } from "./sender-contact";
import { SavedAddressPicker } from "./saved-picker";
import { useContinueAfterCheck } from "./use-continue-after-check";
import { useSavedFill } from "./use-saved-fill";
import { useSlotLabel } from "./slot-label";
import { formClass, StepActions, StepBody, StepCard, useAppChrome } from "./step-chrome";
import { useOrderStep } from "./use-order-step";

type Values = {
  address: AddressDraft;
  landmark: string;
  name: string;
  phone: string;
  slotId: string;
};

/**
 * FE-01: the délégation the price shown on W11 is for, or null while none may be shown (R201: an address that is not served is
 * said before the price). "Voir le prix" on the home page leads here with the delivery typed and W12, which checks it, not
 * opened yet: it is asked here, and the answer stays here.
 */
function useDeliveryZone(to: AddressDraft | undefined): string | null {
  // The home form has no map: an address with a pin waits for W12.
  const wanted = to && !to.zone && !to.pin ? to.zoneId : undefined;
  const [checked, setChecked] = useState<{ asked: string; zone: string | null } | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    void pricingPort()
      .checkZone({ text: "", pin: null, zoneId: wanted })
      .then((answer) => {
        if (active)
          setChecked({
            asked: wanted,
            zone: answer.status === "in-zone" ? answer.zone : null,
          });
      });
    return () => {
      active = false;
    };
  }, [wanted]);
  if (to?.zone) return to.zone.status === "in-zone" ? to.zone.zone : null;
  return wanted && checked?.asked === wanted ? checked.zone : null;
}

/** W11: where the parcel leaves from (CMD-01, CMD-02). */
export function SenderStep({ heading }: { heading: ReactNode }) {
  const { draft, save, goTo } = useOrderStep("sender");
  const from = draft?.sender.address;
  const to = draft?.recipient.address;
  const served = from?.confirmed === true && from.zone?.status === "in-zone";
  const zone = useDeliveryZone(served && to?.confirmed ? to : undefined);
  return (
    <StepBody
      heading={heading}
      price={draft && zone ? <PriceProvisional zone={zone} draft={draft} /> : <PricePending />}
    >
      {draft ? (
        <SenderForm key={draft.idempotencyKey} draft={draft} save={save} goTo={goTo} />
      ) : (
        <StepBusy />
      )}
    </StepBody>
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
  const a = useTranslations("order.address");
  const app = useAppChrome();
  const message = useErrorMessage();
  const slotLabel = useSlotLabel();
  const slots = useMemo(() => exampleAvailableSlots(now()), []);
  const savedSlot = slots.find((slot) => slot.id === draft.sender.slot?.id);

  const { control, register, handleSubmit, subscribe, setError, setValue, getValues, formState } =
    useForm<Values>({
      resolver: zodResolver(senderFormSchema),
      defaultValues: {
        address: draft.sender.address,
        landmark: draft.sender.address.landmark,
        name: draft.sender.name,
        phone: draft.sender.phone,
        // The app asks the slot with the service: the first one stands until then.
        slotId: savedSlot?.id ?? (app ? (slots[0]?.id ?? "") : ""),
      },
    });
  const { errors } = formState;
  // Registered before the other fields, so on submit the form focuses the address first when it
  // is wrong (react-hook-form focuses the first registered field in error, through field.ref).
  const { field: addressField } = useController({ control, name: "address" });
  const [landmark, name, phone] = useWatch({ control, name: ["landmark", "name", "phone"] });
  const addressBox = useRef<HTMLDivElement>(null);
  // Another tab wrote the draft: nothing fills itself.
  const mayPrefill = () => JSON.stringify(loadDraft()?.sender) === JSON.stringify(draft.sender);
  const picking = useSavedFill({
    read: getValues,
    inAddress: (element) => addressBox.current?.contains(element) === true,
  });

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

  const submit = handleSubmit((values) => {
    const open = exampleAvailableSlots(now());
    // In the app no field shows a slot that has started: the first one still to come replaces it.
    const slot = open.find((item) => item.id === values.slotId) ?? (app ? open[0] : undefined);
    if (!slot) {
      setError("slotId", { message: "slotPast" });
      return;
    }
    if (app) save((current) => ({ ...current, sender: { ...current.sender, slot } }));
    goTo(values.address.zone?.status === "out-of-zone" ? "outOfZone" : "recipient");
  });

  const { waiting, onChecking, onSubmit } = useContinueAfterCheck(submit);

  return (
    <form noValidate onSubmit={onSubmit} className={formClass(app)}>
      <StepCard>
        <PickupPointPicker
          address={addressField.value}
          landmark={landmark}
          picking={picking}
          mayPrefill={mayPrefill}
          inAddress={() => {
            const at = document.activeElement;
            return (
              addressBox.current?.contains(at) === true || at?.getAttribute("name") === "landmark"
            );
          }}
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
            picking.fill(
              addressDraftFromSaved(saved.text, saved.landmark, saved.pin, saved.zoneId),
              { landmark: saved.landmark },
              {
                address: addressField.onChange,
                landmark: (value) => setValue("landmark", value),
              },
            );
          }}
        />
        <div ref={addressBox}>
          <AddressField
            label={t("address")}
            value={addressField.value}
            onChange={addressField.onChange}
            inputRef={addressField.ref}
            onChecking={onChecking}
            error={errors.address?.message}
            autoComplete="street-address"
          />
        </div>
        <Field label={t("landmark")}>
          <Input {...register("landmark")} autoComplete="off" />
        </Field>
        <SenderContact
          name={name}
          phone={phone}
          invalid={Boolean(errors.name || errors.phone)}
          prefilled={draft.sender.prefilledContact === contactMark({ name, phone })}
          mayPrefill={mayPrefill}
          onFill={(own, number) => {
            // After "Continuer" pressed too early, the errors go with the values.
            const options = { shouldValidate: formState.isSubmitted };
            setValue("name", own, options);
            setValue("phone", number, options);
            const prefilledContact = contactMark({ name: own, phone: number });
            save((current) => ({ ...current, sender: { ...current.sender, prefilledContact } }));
          }}
        >
          {(focus) => (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t("name")} error={message(errors.name?.message)} required>
                <Input {...register("name")} autoComplete="name" autoFocus={focus} />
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
          )}
        </SenderContact>
        {app ? null : (
          <Field label={t("slot")} error={message(errors.slotId?.message)} required>
            <Select {...register("slotId")}>
              <option value="">{t("slotPlaceholder")}</option>
              {slots.map((slot) => (
                <option key={slot.id} value={slot.id}>
                  {slotLabel(slot)}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </StepCard>
      <StepActions
        start={<CancelOrder draftKey={draft.idempotencyKey} />}
        busyText={waiting ? a("checking") : undefined}
      >
        {c("continue")}
      </StepActions>
    </form>
  );
}
