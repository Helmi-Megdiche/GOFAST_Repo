"use client";

import dynamic from "next/dynamic";
import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import { usesApi } from "@/lib/api/domains";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { roundPin, type Pin } from "@fastgo/domain";
import { AddressCombobox } from "../order/address-combobox";
import { DelegationSelect } from "../order/delegation-select";
import { useCatalog } from "../order/use-catalog";
import { PinMapFrame, PinMapNotLoaded, useSuggestionPick } from "@fastgo/ui/address";

const PinMap = dynamic(
  () => import("../order/pin-map").catch(() => ({ default: PinMapNotLoaded })),
  {
    ssr: false,
    loading: () => <PinMapFrame />,
  },
);

/** `pin` (CMD-02) is there only when the form has its map (the API). */
export type AddressValues = {
  label: string;
  text: string;
  landmark: string;
  pin?: Pin | null;
  /** CMD-02: the délégation, in the address book on the API; null takes the stored one away. */
  zoneId?: string | null;
};

/** What a save tells the form: keep it open with errors, or close it. */
export type SaveOutcome =
  | { status: "ok" }
  | { status: "gone" }
  | { status: "auth" }
  | { status: "forbidden" }
  | { status: "invalid"; fields: string[] }
  | { status: "failed" };

/**
 * Add or edit one address: a name, the address and an optional landmark. The zone is checked when it
 * is used (R201). On the API it has the address search and an optional map pin (CMD-02). Also the
 * form of a merchant's pickup points (P06): `namespace` holds the wording, `limits` the lengths the
 * contract sets.
 */
export function AddressForm({
  namespace,
  limits,
  initial,
  onSave,
  onCancel,
}: {
  namespace: "addressBook.form" | "pickupPoints.form";
  limits?: Record<"label" | "text" | "landmark", number>;
  initial: AddressValues | null;
  onSave: (values: AddressValues) => Promise<SaveOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations(namespace);
  const tErrors = useTranslations("apiErrors");
  const message = useErrorMessage();
  const headingId = useId();
  const labelRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const [values, setValues] = useState<AddressValues>({
    label: initial?.label ?? "",
    text: initial?.text ?? "",
    landmark: initial?.landmark ?? "",
  });
  const withMap = usesApi("pricing");
  // Pickup points keep no délégation (their contract has none).
  const withZone = withMap && namespace === "addressBook.form";
  const { catalog } = useCatalog(withZone);
  const [zoneId, setZoneId] = useState(initial?.zoneId ?? "");
  const a = useTranslations("order.address");
  const [pin, setPin] = useState(initial?.pin ?? null);
  // The street the pin was placed for, as in the order form: another one asks to check the pin.
  const [pinText, setPinText] = useState(initial?.pin ? initial.text.trim() : undefined);
  const [suggested, setSuggested] = useState(false);
  const suggestion = useSuggestionPick(
    values.text,
    (text) => {
      setValues((current) => ({ ...current, text }));
      setPin(null);
      setPinText(undefined);
      setSuggested(false);
    },
    ({ text, pin: at }, hasMap) => {
      setValues((current) => ({ ...current, text }));
      // With no map no pin: never one the customer cannot see; an earlier one was for elsewhere.
      setPin(hasMap ? roundPin(at) : null);
      setPinText(hasMap ? text.trim() : undefined);
      setSuggested(hasMap);
    },
  );
  const toCheck = pin != null && pinText !== undefined && pinText !== values.text.trim();
  const [errors, setErrors] = useState<{ label?: string; text?: string }>({});
  const [failed, setFailed] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const next = {
      label: values.label.trim() === "" ? "required" : undefined,
      text: values.text.trim() === "" ? "required" : undefined,
    };
    setErrors(next);
    setFailed(false);
    setForbidden(false);
    // The first field in error takes the focus.
    if (next.label) return labelRef.current?.focus();
    if (next.text) return textRef.current?.focus();
    setBusy(true);
    // A pin of another street is not kept: used later, nothing would say to check it (R209).
    // A délégation switched off since is no longer offered: the select shows none, so none is sent (the API would refuse it).
    const offered = catalog?.zones.some((zone) => zone.id === zoneId) ? zoneId : "";
    const zone = withZone && catalog ? offered || (initial?.zoneId ? null : undefined) : undefined;
    const outcome = await onSave({
      ...values,
      ...(withMap ? { pin: toCheck ? null : pin } : {}),
      ...(zone === undefined ? {} : { zoneId: zone }),
    });
    // "ok" and "gone" close the form (it unmounts); the other answers keep it, filled (R202 spirit).
    if (outcome.status === "ok" || outcome.status === "gone") return;
    // "auth": the page is leaving for sign-in; the form stays as it is and shows nothing new.
    if (outcome.status === "auth") return;
    setBusy(false);
    if (outcome.status === "forbidden") {
      setForbidden(true);
      return;
    }
    if (outcome.status === "invalid") {
      // The server names the inputs: each error goes on its own field (server text is never shown).
      const server = {
        label: outcome.fields.includes("label") ? "required" : undefined,
        text: outcome.fields.includes("text") ? "required" : undefined,
      };
      setErrors(server);
      if (server.label) labelRef.current?.focus();
      else if (server.text) textRef.current?.focus();
      else setFailed(true);
    } else {
      setFailed(true);
    }
  }

  return (
    <form noValidate aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="group/address flex flex-col gap-4">
        <h3 id={headingId} className="text-h4">
          {initial ? t("editTitle") : t("addTitle")}
        </h3>
        <Field label={t("label")} hint={t("labelHint")} error={message(errors.label)} required>
          <Input
            maxLength={limits?.label}
            ref={labelRef}
            value={values.label}
            onChange={(event) => setValues({ ...values, label: event.target.value })}
            autoFocus
          />
        </Field>
        <Field label={t("text")} error={message(errors.text)} required>
          {withMap ? (
            <AddressCombobox
              maxLength={limits?.text}
              ref={textRef}
              value={values.text}
              autoComplete="street-address"
              hasMap={suggestion.hasMap}
              onType={(text) => setValues((current) => ({ ...current, text }))}
              onPick={suggestion.pick}
              onBlur={() => {
                if (pin && !pinText) setPinText(values.text.trim() || undefined);
              }}
            />
          ) : (
            <Input
              maxLength={limits?.text}
              ref={textRef}
              value={values.text}
              autoComplete="street-address"
              onChange={(event) => setValues({ ...values, text: event.target.value })}
            />
          )}
        </Field>
        {withZone && catalog ? (
          <Field label={a("delegation")}>
            <DelegationSelect
              zones={catalog.zones}
              value={zoneId}
              onChange={(event) => setZoneId(event.target.value)}
            />
          </Field>
        ) : null}
        <Field label={t("landmark")}>
          <Input
            maxLength={limits?.landmark}
            value={values.landmark}
            autoComplete="off"
            onChange={(event) => setValues({ ...values, landmark: event.target.value })}
          />
        </Field>
        {withMap ? (
          <PinMap
            label={t("text")}
            toCheck={toCheck}
            zoneId={undefined}
            pin={pin}
            suggested={suggested}
            onMap={suggestion.onMap}
            onPin={(next) => {
              setSuggested(false);
              setPin(next && roundPin(next));
              setPinText((next && values.text.trim()) || undefined);
            }}
          />
        ) : null}
        {failed ? <Alert tone="error">{t("network")}</Alert> : null}
        {forbidden ? <Alert tone="error">{tErrors("ACCESS_DENIED")}</Alert> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {t("save")}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>
      </Card>
    </form>
  );
}
