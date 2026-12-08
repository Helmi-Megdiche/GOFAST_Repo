"use client";

import { useEffect, useRef, useState, type RefCallback } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Field, Input, Select } from "@fastgo/ui";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { pricingPort } from "@/lib/data";
import type { AddressDraft } from "@/lib/order/draft";
import { delegationGroups, MIN_ADDRESS_TEXT, typedAddress } from "@/lib/order/funnel";
import { useCatalog } from "./use-catalog";

/**
 * The address on the API (GH-158): free text and a délégation picked from the catalog, no suggestion
 * and no map pin. The zone check runs on the délégation; typing never changes it.
 */
export function DelegationAddressField({
  label,
  value,
  onChange,
  error,
  autoComplete,
  inputRef,
}: {
  label: string;
  value: AddressDraft;
  onChange: (next: AddressDraft) => void;
  error?: string;
  autoComplete?: string;
  /** react-hook-form's field.ref: given to the first of the two controls that is wrong. */
  inputRef?: RefCallback<HTMLElement>;
}) {
  const t = useTranslations("order.address");
  const s = useTranslations("order.service");
  const message = useErrorMessage();
  const locale = useLocale();
  const { catalog, failed, reload } = useCatalog();
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  // The zone check answers after the visitor may have typed again: merge into the latest value.
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);

  async function check(address: AddressDraft) {
    setChecking(true);
    setCheckFailed(false);
    const zone = await pricingPort().checkZone(address);
    // Another délégation was picked meanwhile: its own check answers.
    if (latest.current.zoneId !== address.zoneId) return;
    setChecking(false);
    if (zone.status === "in-zone" || zone.status === "out-of-zone") {
      onChange({ ...latest.current, zone });
    } else {
      setCheckFailed(true);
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

  const textWrong = value.text.trim().length < MIN_ADDRESS_TEXT;
  const status = checking
    ? t("checking")
    : value.zone?.status === "in-zone"
      ? t("inZone")
      : value.zone?.status === "out-of-zone"
        ? t("outOfZone")
        : null;

  return (
    <div className="flex flex-col gap-3">
      <Field
        label={label}
        hint={t("delegationHint")}
        error={error && textWrong ? message("required") : undefined}
        required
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
          required
        >
          <Select
            ref={textWrong ? undefined : inputRef}
            value={catalog && value.zoneId ? value.zoneId : ""}
            onChange={(event) => pick(event.target.value)}
          >
            <option value="">{t("delegationPlaceholder")}</option>
            {delegationGroups(catalog?.zones ?? [], locale, (key) => t(`governorates.${key}`)).map(
              (group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.zones.map((zone) => (
                    <option key={zone.id} value={zone.id}>
                      {zone.label}
                    </option>
                  ))}
                </optgroup>
              ),
            )}
          </Select>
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
      {checkFailed && !checking && value.zoneId ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>{t("checkFailed")}</span>
            <Button variant="secondary" size="sm" onClick={() => void check(latest.current)}>
              {s("retry")}
            </Button>
          </div>
        </Alert>
      ) : null}
    </div>
  );
}
