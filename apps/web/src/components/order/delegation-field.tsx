"use client";

import dynamic from "next/dynamic";
import { useEffect, type RefCallback } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field } from "@fastgo/ui";
import { MIN_ADDRESS_TEXT, pinToCheck, typedAddress, withPinText } from "@fastgo/domain";
import {
  PinMapFrame,
  PinMapNotLoaded,
  useLocatedAddress,
  useSuggestionPick,
} from "@fastgo/ui/address";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { pricingPort } from "@/lib/data";
import type { AddressDraft } from "@/lib/order/draft";
import { AddressCombobox } from "./address-combobox";
import { DelegationSelect } from "./delegation-select";
import { useCatalog } from "./use-catalog";

// MapLibre needs the browser, and the home form that shares the hook below has no map.
const PinMap = dynamic(() => import("./pin-map").catch(() => ({ default: PinMapNotLoaded })), {
  ssr: false,
  loading: () => <PinMapFrame />,
});

/**
 * What an address on the API needs (GH-158): the catalog's délégations, the pick and its zone check.
 * The zone check runs on the pin when there is one (CMD-02), else on the délégation; typing never
 * changes either. Shared by the funnel field below
 * and by the home form's row (`components/home/api-quote-form.tsx`), which only differ in layout.
 */
export function useDelegationAddress(value: AddressDraft, onChange: (next: AddressDraft) => void) {
  const t = useTranslations("order.address");
  const { catalog, failed, reload } = useCatalog();
  const located = useLocatedAddress({
    value,
    onChange,
    checkZone: (address) => pricingPort().checkZone(address),
  });

  return {
    ...located,
    catalog,
    /** The catalog could not be read: no délégation to pick. */
    failed,
    reload,
    /** The line under the address: checking, served or not served; null when there is nothing to say. */
    status: located.status && t(located.status),
    checking: located.status === "checking",
  };
}

/**
 * The address on the API (GH-158): free text with suggested places, a délégation picked from the
 * catalog and an optional map pin (CMD-02).
 */
export function DelegationAddressField({
  label,
  value,
  onChange,
  error,
  autoComplete,
  inputRef,
  required = true,
  onChecking,
}: {
  /** Told while the zone check of this address is on its way. */
  onChecking?: (checking: boolean) => void;
  label: string;
  value: AddressDraft;
  onChange: (next: AddressDraft) => void;
  error?: string;
  autoComplete?: string;
  /** react-hook-form's field.ref: given to the first of the two controls that is wrong. */
  inputRef?: RefCallback<HTMLElement>;
  /** False where both addresses may be left empty. */
  required?: boolean;
}) {
  const t = useTranslations("order.address");
  const s = useTranslations("order.service");
  const message = useErrorMessage();
  const apiError = useTranslations("apiErrors");
  const {
    catalog,
    failed,
    reload,
    pick,
    place,
    hold,
    suggest,
    status,
    checking,
    checkFailed,
    retryCheck,
  } = useDelegationAddress(value, onChange);
  useEffect(() => {
    onChecking?.(checking);
  }, [checking, onChecking]);
  const fill = (text: string) => onChange(typedAddress(value, text));
  const suggestion = useSuggestionPick(value.text, hold, suggest);

  // A street typed after its pin and not left before a reload is still the pin's street.
  useEffect(() => {
    const next = withPinText(value);
    if (next !== value) onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on open only
  }, []);

  const textWrong = value.text.trim().length < MIN_ADDRESS_TEXT;

  return (
    <div className="group/address flex flex-col gap-3">
      <Field
        label={label}
        hint={t("delegationHint")}
        error={error && textWrong ? message("required") : undefined}
        required={required}
      >
        <AddressCombobox
          ref={textWrong || failed ? inputRef : undefined}
          value={value.text}
          autoComplete={autoComplete ?? "off"}
          hasMap={suggestion.hasMap}
          onType={fill}
          onPick={suggestion.pick}
          onBlur={() => {
            const next = withPinText(value);
            if (next !== value) onChange(next);
          }}
        />
      </Field>
      {failed ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>{t("delegationsFailed")}</span>
            <Button variant="secondary" size="sm" onClick={reload}>
              {s("retry")}
            </Button>
          </div>
        </Alert>
      ) : (
        <Field
          label={t("delegation")}
          error={error && !value.zoneId ? t("delegationMissing") : undefined}
          required={required}
        >
          <DelegationSelect
            zones={catalog?.zones ?? []}
            ref={textWrong ? undefined : inputRef}
            value={catalog && value.zoneId ? value.zoneId : ""}
            onChange={(event) => {
              suggestion.forget();
              pick(event.target.value);
            }}
          />
        </Field>
      )}
      <p
        role="status"
        className={
          value.zone?.status === "out-of-zone"
            ? "text-xs font-medium text-danger"
            : "text-xs font-medium text-success"
        }
      >
        {status}
      </p>
      {checkFailed ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>
              {checkFailed === "limited" ? apiError("TOO_MANY_ATTEMPTS") : t("checkFailed")}
            </span>
            <Button variant="secondary" size="sm" onClick={retryCheck}>
              {s("retry")}
            </Button>
          </div>
        </Alert>
      ) : null}
      <PinMap
        label={label}
        toCheck={pinToCheck(value)}
        zoneId={value.zoneId}
        pin={value.pin}
        onPin={place}
        suggested={value.suggested}
        onMap={suggestion.onMap}
      />
    </div>
  );
}
