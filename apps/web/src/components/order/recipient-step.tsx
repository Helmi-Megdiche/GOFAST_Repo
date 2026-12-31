"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useController, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Button, Checkbox, Field, Icon, Input, Select } from "@fastgo/ui";
import { getSession } from "@/lib/data/session";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import type { AddressDraft, OrderDraft } from "@/lib/order/draft";
import { clearUnconfirmed, peekUnconfirmed } from "@/lib/order/funnel";
import { normalizePhone } from "@fastgo/domain";
import { recipientFormSchema } from "@/lib/order/schemas";
import { StepBusy } from "./busy";
import { PricePending, PriceProvisional } from "./price-aside";
import { addressDraftFromSaved } from "@/lib/order/saved";
import { AddressField } from "./address-field";
import { SavedAddressPicker, SavedRecipientPicker } from "./saved-picker";
import { useContinueAfterCheck } from "./use-continue-after-check";
import { useSavedFill, type FillWriters } from "./use-saved-fill";
import { formClass, StepActions, StepBody, StepCard, useAppChrome } from "./step-chrome";
import { useOrderStep } from "./use-order-step";

type Values = {
  address: AddressDraft;
  landmark: string;
  name: string;
  phone: string;
  instructions: string;
  smsLanguage: "fr" | "ar" | "en";
  save: boolean;
};

/** W12: where the parcel goes (CMD-01, CMD-02). */
export function RecipientStep({ heading }: { heading: ReactNode }) {
  const step = useOrderStep("recipient");
  const zone = step.draft?.recipient.address.zone;
  return (
    <StepBody
      heading={heading}
      price={
        zone?.status === "in-zone" && step.draft?.recipient.address.confirmed ? (
          <PriceProvisional zone={zone.zone} draft={step.draft} />
        ) : (
          <PricePending />
        )
      }
    >
      {step.draft ? (
        <RecipientForm
          key={step.draft.idempotencyKey}
          draft={step.draft}
          save={step.save}
          goTo={step.goTo}
        />
      ) : (
        <StepBusy />
      )}
    </StepBody>
  );
}

function RecipientForm({
  draft,
  save,
  goTo,
}: { draft: OrderDraft } & Pick<ReturnType<typeof useOrderStep>, "save" | "goTo">) {
  const t = useTranslations("order.recipient");
  const c = useTranslations("cmd");
  const a = useTranslations("order.address");
  const app = useAppChrome();
  const [contactsFailed, setContactsFailed] = useState(false);
  const message = useErrorMessage();
  // "Enregistrer ce destinataire" is mock only and needs a session (decision 23).
  const signedIn = getSession() != null;

  const {
    control,
    register,
    handleSubmit,
    setValue,
    getValues,
    setError,
    clearErrors,
    subscribe,
    formState,
  } = useForm<Values>({
    resolver: zodResolver(recipientFormSchema),
    defaultValues: {
      address: draft.recipient.address,
      landmark: draft.recipient.address.landmark,
      name: draft.recipient.name,
      phone: draft.recipient.phone,
      instructions: draft.recipient.instructions,
      smsLanguage: draft.recipient.smsLanguage,
      save: draft.recipient.save,
    },
  });
  const { errors } = formState;
  // Registered before the other fields, so on submit the form focuses the address first when it
  // is wrong (react-hook-form focuses the first registered field in error, through field.ref).
  const { field: addressField } = useController({ control, name: "address" });
  const addressBox = useRef<HTMLDivElement>(null);
  const picking = useSavedFill({
    read: getValues,
    inAddress: (element) => addressBox.current?.contains(element) === true,
  });
  const write: FillWriters = {
    address: addressField.onChange,
    landmark: (value) => setValue("landmark", value),
    name: (value) => setValue("name", value),
    phone: (value) => setValue("phone", value),
    smsLanguage: (value) => setValue("smsLanguage", value as Values["smsLanguage"]),
  };

  // A quote refused this address (GH-158): its field says why.
  const [refused] = useState(() => peekUnconfirmed() === "recipient");
  useEffect(() => {
    if (!refused) return;
    clearUnconfirmed();
    setError("address", { message: "addressNotConfirmed" });
  }, [refused, setError]);

  useEffect(() => {
    return subscribe({
      formState: { values: true },
      callback: ({ values }) => {
        save((current) => ({
          ...current,
          recipient: {
            address: { ...(values.address as AddressDraft), landmark: values.landmark ?? "" },
            name: values.name ?? "",
            phone: values.phone ?? "",
            instructions: values.instructions ?? "",
            smsLanguage: values.smsLanguage ?? "fr",
            save: values.save === true,
          },
        }));
      },
    });
  }, [subscribe, save]);

  /** APP-03: name and number from the phone's contacts. Cancelled: nothing changes. */
  async function fromContacts(pick: NonNullable<NonNullable<typeof app>["pickContact"]>) {
    setContactsFailed(false);
    try {
      const contact = await pick();
      if (!contact) return;
      if (contact.name) setValue("name", contact.name, { shouldDirty: true });
      setValue("phone", normalizePhone(contact.phone) ?? contact.phone, { shouldDirty: true });
      clearErrors(["name", "phone"]);
    } catch {
      setContactsFailed(true);
    }
  }

  const submit = handleSubmit((values) => {
    goTo(values.address.zone?.status === "out-of-zone" ? "outOfZone" : "parcel");
  });

  const { waiting, onChecking, onSubmit } = useContinueAfterCheck(submit);

  return (
    <form noValidate onSubmit={onSubmit} className={formClass(app)}>
      <StepCard>
        <SavedRecipientPicker
          onPick={(saved) => {
            const { landmark, name, phone, locale } = saved;
            picking.fill(
              addressDraftFromSaved(saved.address, landmark, saved.pin, saved.zoneId),
              { landmark, name, phone, smsLanguage: locale },
              write,
            );
          }}
        />
        <SavedAddressPicker
          onPick={(saved) => {
            // The zone is checked now: an address that left the zone goes to W17 (R201).
            picking.fill(
              addressDraftFromSaved(saved.text, saved.landmark, saved.pin, saved.zoneId),
              { landmark: saved.landmark },
              write,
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
          />
        </div>
        <Field label={t("landmark")}>
          <Input {...register("landmark")} autoComplete="off" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("name")} error={message(errors.name?.message)} required>
            <Input {...register("name")} />
          </Field>
          <Field
            label={t("phone")}
            hint={t("phoneHint")}
            error={message(errors.phone?.message)}
            required
          >
            <Input {...register("phone")} type="tel" dir="ltr" placeholder="+216 50 000 000" />
          </Field>
        </div>
        <Field label={t("instructions")}>
          <Input {...register("instructions")} />
        </Field>
        <Field label={t("smsLanguage")}>
          <Select {...register("smsLanguage")}>
            <option value="fr">{t("languages.fr")}</option>
            <option value="ar">{t("languages.ar")}</option>
            <option value="en">{t("languages.en")}</option>
          </Select>
        </Field>
        {app?.pickContact ? (
          <div className="flex flex-col gap-1.5">
            <Button
              variant="ghost"
              className="self-start border-transparent px-1 text-orange-dark"
              onClick={() => void fromContacts(app.pickContact!)}
            >
              <Icon name="users" />
              {t("contacts")}
            </Button>
            {contactsFailed ? (
              <p role="alert" className="text-2xs font-medium text-danger">
                {t("contactsFailed")}
              </p>
            ) : null}
          </div>
        ) : null}
        {signedIn ? <Checkbox id="save-recipient" label={t("save")} {...register("save")} /> : null}
      </StepCard>
      <StepActions back={() => goTo("sender")} busyText={waiting ? a("checking") : undefined}>
        {c("continue")}
      </StepActions>
    </form>
  );
}
