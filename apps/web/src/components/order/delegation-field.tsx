"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type RefCallback } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field } from "@fastgo/ui";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { pricingPort } from "@/lib/data";
import type { AddressSuggestion } from "@/lib/data/ports";
import type { AddressDraft } from "@/lib/order/draft";
import {
  MIN_ADDRESS_TEXT,
  pinToCheck,
  typedAddress,
  withDelegation,
  withPin,
  withPinCheck,
  withPinText,
  withSuggestion,
} from "@/lib/order/funnel";
import { samePin, type Pin } from "@/lib/order/map-pin";
import { AddressCombobox } from "./address-combobox";
import { DelegationSelect } from "./delegation-select";
import { useCatalog } from "./use-catalog";
import { PinMapFrame } from "./pin-map-frame";
import { useSuggestionPick } from "./use-suggestion-pick";

// MapLibre needs the browser, and the home form that shares the hook below has no map.
const PinMap = dynamic(() => import("./pin-map"), {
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
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState<"failed" | "limited" | null>(null);
  // The zone check answers after the visitor may have typed again: merge into the latest value.
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);
  /** The pin whose check is on its way. */
  const asked = useRef<string | null>(null);

  async function check(address: AddressDraft) {
    const key = address.pin ? `${address.pin.x},${address.pin.y}` : null;
    asked.current = key;
    setChecking(true);
    setCheckFailed(null);
    const zone = await pricingPort().checkZone(address);
    if (asked.current === key) asked.current = null;
    // Another délégation or pin was chosen meanwhile: its own check answers.
    const now = latest.current;
    if (now.zoneId !== address.zoneId || !samePin(now.pin, address.pin)) return;
    setChecking(false);
    if (zone.status === "in-zone" || zone.status === "out-of-zone") {
      onChange(address.pin ? withPinCheck(now, zone) : { ...now, zone });
    } else {
      setCheckFailed(zone.status === "limited" ? "limited" : "failed");
    }
  }

  /** A new pin or délégation: kept, then checked. */
  function locate(next: AddressDraft) {
    latest.current = next;
    onChange(next);
    setCheckFailed(null);
    if (next.pin || next.zoneId) void check(next);
    else setChecking(false);
  }

  const pick = (zoneId: string) => locate(withDelegation(latest.current, zoneId));
  const place = (pin: Pin | null) => locate(withPin(latest.current, pin));

  // A saved draft whose check never answered (reload, failure) is checked when the step opens.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the check starts on open
    if ((value.zoneId || value.pin) && !value.zone) void check(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A pin that arrives from outside with no zone (a saved address, CMD-02) is checked once: the
  // dependency stays the same after a failure, and `asked` skips the check `locate` already sent.
  const unchecked = value.pin && !value.zone ? `${value.pin.x},${value.pin.y}` : null;
  useEffect(() => {
    if (unchecked && asked.current !== unchecked) void check(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unchecked]);

  // A pickup point or a saved address picked during a check takes the délégation away: nothing is checked.
  const located = Boolean(value.zoneId || value.pin);
  const status =
    checking && located
      ? t("checking")
      : value.zone?.status === "in-zone"
        ? t("inZone")
        : value.zone?.status === "out-of-zone"
          ? t("outOfZone")
          : null;

  return {
    catalog,
    /** The catalog could not be read: no délégation to pick. */
    failed,
    reload,
    pick,
    /** CMD-02: the pin placed, moved or removed (null). */
    place,
    /** CMD-02: a suggestion picked before the map is known: what was located was another place. */
    hold: (text: string) => locate(withDelegation({ ...latest.current, text }, "")),
    /** CMD-02: a picked suggestion; with no map its délégation, never an unseen pin. */
    suggest: ({ text, pin, zoneId }: AddressSuggestion, hasMap: boolean) =>
      locate(
        hasMap
          ? withSuggestion(latest.current, text, pin)
          : withDelegation({ ...latest.current, text }, zoneId ?? ""),
      ),
    /** The line under the address: checking, served or not served; null when there is nothing to say. */
    status,
    /** The check of the pin or délégation did not answer: "limited" after too many tries. */
    checkFailed: checkFailed && !checking && located ? checkFailed : null,
    retryCheck: () => void check(latest.current),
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
}: {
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
  const { catalog, failed, reload, pick, place, hold, suggest, status, checkFailed, retryCheck } =
    useDelegationAddress(value, onChange);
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
