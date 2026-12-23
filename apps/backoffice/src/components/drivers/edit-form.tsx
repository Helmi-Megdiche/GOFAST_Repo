"use client";

import { useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Checkbox, Field, Input, Select } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import {
  VEHICLE_KINDS,
  formFromProfile,
  patchBody,
  zoneParts,
  updateProfile,
  type DriverForm,
  type DriverProfile,
  type DriverProfileChange,
  type FormField,
  type VehicleKind,
  type Zone,
} from "@/lib/drivers";
import { useSession } from "../session";

type Outcome =
  "noChange" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" | "form" | null;

/**
 * DR19 G: the form of Logistique and Admin (the screen does not offer it to other roles). PATCH sends only what changed, and `zones` as the
 * whole list (it replaces the previous one). A 400 on a field is shown on that field; a busy server (409) wrote nothing and offers to send the
 * same body again. Replay is by state: no key.
 */
export function EditForm({
  profile,
  zones,
  onSaved,
  onActivity,
}: {
  profile: DriverProfile;
  zones: Zone[];
  onSaved: () => void;
  /** Any edit or new send clears the notice of the previous save. */
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail");
  const vehicles = useTranslations("backoffice.drivers.vehicles");
  const zoneText = useTranslations("backoffice.drivers.zone");
  const locale = useLocale() as Locale;
  const { client, reload: reloadSession } = useSession();
  // null while the person has typed nothing: the form then follows the profile, also when a live re-read brings a newer one. From the first
  // edit it keeps what was typed and the profile it started from, so a field the person did not touch is never sent back.
  const [edit, setEdit] = useState<{ base: DriverProfile; form: DriverForm } | null>(null);
  const base = edit?.base ?? profile;
  const form = edit?.form ?? formFromProfile(profile);
  /** `typedInPart`: a date input holds part of a date, which reads as "" but is an edit too. */
  const update = (to: (f: DriverForm) => DriverForm, typedInPart = false) =>
    setEdit((previous) => {
      const from = previous?.base ?? profile;
      const next = to(previous?.form ?? formFromProfile(profile));
      const untouched = !typedInPart && patchBody(from, next) === null;
      return untouched ? null : { base: from, form: next };
    });
  const [errors, setErrors] = useState<Partial<Record<FormField, "invalid" | "incomplete">>>({});
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<DriverProfileChange | null>(null);
  const sending = useRef(false);
  // "Retry" submits the form again: any edit hides it, so the same body is sent only while nothing changed, and the checks run again.
  const formRef = useRef<HTMLFormElement>(null);

  // The zones to offer: the active ones, and the switched-off ones the driver still has (so they can be taken off).
  const sortKey = (z: Zone) => {
    const { name, governorate } = zoneParts(z, locale);
    return `${name} ${governorate}`;
  };
  const offered = zones
    .filter((z) => z.active || base.zones.includes(z.id) || form.zones.includes(z.id))
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b), locale));

  const send = async (body: DriverProfileChange) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setOutcome(null);
    setErrors({});
    onActivity();
    setPending(body);
    const answer = await updateProfile(client, profile.driver_id, body);
    sending.current = false;
    setBusy(false);
    switch (answer.status) {
      case "ok":
        setPending(null);
        onSaved();
        return;
      case "unauthorized":
        reloadSession();
        return;
      case "invalid": {
        const named = answer.fields.filter((f): f is FormField => f !== "form");
        setErrors(Object.fromEntries(named.map((f) => [f, "invalid" as const])));
        if (answer.fields.includes("form")) setOutcome("form");
        setPending(null);
        return;
      }
      default:
        setOutcome(answer.status);
    }
  };

  /**
   * A date typed in part (`12/` and nothing more) reads as "" but is not an emptied field: it is refused on its field and nothing is sent.
   * Only a field the user really emptied goes as `null`.
   */
  const incompleteDates = (formEl: HTMLFormElement) => {
    const found: Partial<Record<FormField, "incomplete">> = {};
    for (const field of ["licence_until", "insurance_until", "inspection_until"] as const) {
      const input = formEl.elements.namedItem(field);
      if (input instanceof HTMLInputElement && input.validity.badInput) found[field] = "incomplete";
    }
    return found;
  };

  const dateError = (kind: "invalid" | "incomplete" | undefined, field: FormField) =>
    kind === "incomplete"
      ? t("edit.errors.dateIncomplete")
      : kind
        ? t(`edit.errors.${field}` as "edit.errors.insurance_until")
        : undefined;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const partial = incompleteDates(event.currentTarget);
    if (Object.keys(partial).length > 0) {
      setErrors(partial);
      setPending(null);
      setOutcome(null);
      onActivity();
      return;
    }
    const body = patchBody(base, form);
    if (body === null) {
      setErrors({});
      setPending(null);
      setOutcome("noChange");
      return;
    }
    void send(body);
  };

  // A date typed in part fires no change event while the field still reads "".
  const typing = (event: { currentTarget: HTMLInputElement }) =>
    update((f) => f, event.currentTarget.validity.badInput);

  const change = (next: Partial<DriverForm>) => {
    update((f) => ({ ...f, ...next }));
    setErrors({});
    setOutcome(null);
    setPending(null);
    onActivity();
  };

  const toggle = (id: string) => {
    onActivity();
    setPending(null);
    setOutcome(null);
    setErrors((e) => {
      const next = { ...e };
      delete next.zones;
      return next;
    });
    update((f) => ({
      ...f,
      zones: f.zones.includes(id) ? f.zones.filter((z) => z !== id) : [...f.zones, id],
    }));
  };

  return (
    <Card as="section" aria-labelledby="edit-title" className="flex flex-col gap-4">
      <h2 id="edit-title" className="text-h4">
        {t("edit.title")}
      </h2>
      <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-5">
        <fieldset
          className="flex min-w-0 flex-col gap-3"
          aria-describedby={errors.zones ? "zones-error" : "zones-hint"}
        >
          <legend className="text-xs font-medium text-ink">{t("edit.zones")}</legend>
          <p id="zones-hint" className="text-2xs text-muted">
            {t("edit.zonesHint")}
          </p>
          <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {offered.map((zone) => (
              <Checkbox
                key={zone.id}
                label={zoneText(zone.active ? "label" : "labelInactive", zoneParts(zone, locale))}
                checked={form.zones.includes(zone.id)}
                onChange={() => toggle(zone.id)}
              />
            ))}
          </div>
          {errors.zones ? (
            <p id="zones-error" className="text-2xs font-medium text-danger">
              {t("edit.errors.zones")}
            </p>
          ) : null}
        </fieldset>

        <div className="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field
            label={t("edit.vehicle")}
            error={errors.vehicle_kind ? t("edit.errors.vehicle_kind") : undefined}
          >
            <Select
              value={form.vehicle}
              onChange={(e) => change({ vehicle: e.target.value as VehicleKind | "" })}
            >
              <option value="">{t("edit.vehicleNone")}</option>
              {VEHICLE_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {vehicles(kind)}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label={t("edit.licence")}
            hint={t("edit.dateHint")}
            error={dateError(errors.licence_until, "licence_until")}
          >
            <Input
              type="date"
              name="licence_until"
              value={form.licence}
              onChange={(e) => change({ licence: e.target.value })}
              onKeyUp={typing}
            />
          </Field>
          <Field
            label={t("edit.insurance")}
            hint={t("edit.dateHint")}
            error={dateError(errors.insurance_until, "insurance_until")}
          >
            <Input
              type="date"
              name="insurance_until"
              value={form.insurance}
              onChange={(e) => change({ insurance: e.target.value })}
              onKeyUp={typing}
            />
          </Field>
          <Field
            label={t("edit.inspection")}
            hint={t("edit.dateHint")}
            error={dateError(errors.inspection_until, "inspection_until")}
          >
            <Input
              type="date"
              name="inspection_until"
              value={form.inspection}
              onChange={(e) => change({ inspection: e.target.value })}
              onKeyUp={typing}
            />
          </Field>
        </div>

        {outcome === "noChange" ? <Alert tone="info">{t("edit.noChange")}</Alert> : null}
        {outcome && outcome !== "noChange" ? (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {t(`edit.errors.${outcome}`)}
              {pending &&
              (outcome === "busy" || outcome === "unavailable" || outcome === "unsure") ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => formRef.current?.requestSubmit()}
                >
                  {t("edit.retryBusy")}
                </Button>
              ) : null}
            </span>
          </Alert>
        ) : null}

        <div>
          <Button type="submit" disabled={busy}>
            {busy ? t("edit.saving") : t("edit.save")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
