"use client";

import { useEffect, useRef, useState, type RefCallback } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, Input } from "@fastgo/ui";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { pricingPort } from "@/lib/data";
import type { AddressDraft } from "@/lib/order/draft";
import { MIN_ADDRESS_TEXT, typedAddress } from "@/lib/order/funnel";
import { DelegationSelect } from "./delegation-select";
import { useCatalog } from "./use-catalog";

/**
 * What an address on the API needs (GH-158): the catalog's délégations, the pick and its zone check.
 * The zone check runs on the délégation; typing never changes it. Shared by the funnel field below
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

  async function check(address: AddressDraft) {
    setChecking(true);
    setCheckFailed(null);
    const zone = await pricingPort().checkZone(address);
    // Another délégation was picked meanwhile: its own check answers.
    if (latest.current.zoneId !== address.zoneId) return;
    setChecking(false);
    if (zone.status === "in-zone" || zone.status === "out-of-zone") {
      onChange({ ...latest.current, zone });
    } else {
      setCheckFailed(zone.status === "limited" ? "limited" : "failed");
    }
  }

  function pick(zoneId: string) {
    const picked = { ...latest.current, zoneId: zoneId || undefined, zone: null };
    const next = typedAddress(picked, picked.text);
    latest.current = next;
    onChange(next);
    if (zoneId) void check(next);
    else setChecking(false);
  }

  // A saved draft whose check never answered (reload, failure) is checked when the step opens.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the check starts on open
    if (value.zoneId && !value.zone) void check(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A pickup point or a saved address picked during a check takes the délégation away: nothing is checked.
  const status =
    checking && value.zoneId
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
    /** The line under the address: checking, served or not served; null when there is nothing to say. */
    status,
    /** The check of the picked délégation did not answer: "limited" after too many tries. */
    checkFailed: checkFailed && !checking && value.zoneId ? checkFailed : null,
    retryCheck: () => void check(latest.current),
  };
}

/**
 * The address on the API (GH-158): free text and a délégation picked from the catalog, no suggestion
 * and no map pin.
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
  const { catalog, failed, reload, pick, status, checkFailed, retryCheck } = useDelegationAddress(
    value,
    onChange,
  );

  const textWrong = value.text.trim().length < MIN_ADDRESS_TEXT;

  return (
    <div className="flex flex-col gap-3">
      <Field
        label={label}
        hint={t("delegationHint")}
        error={error && textWrong ? message("required") : undefined}
        required={required}
      >
        <Input
          ref={textWrong || failed ? inputRef : undefined}
          value={value.text}
          autoComplete={autoComplete ?? "off"}
          onChange={(event) => onChange(typedAddress(value, event.target.value))}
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
            onChange={(event) => pick(event.target.value)}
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
    </div>
  );
}
