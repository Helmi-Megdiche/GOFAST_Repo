"use client";

import { useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Checkbox, Field, Input, Select } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import {
  VEHICLE_KINDS,
  formFromProfile,
  patchBody,
  zoneLabel,
  updateProfile,
  type DriverForm,
  type DriverProfile,
  type DriverProfileChange,
  type FormField,
  type VehicleKind,
  type Zone,
} from "@/lib/drivers";
import { useSession } from "../session";

type Outcome = "noChange" | "forbidden" | "notFound" | "busy" | "unavailable" | "form" | null;

/**
 * DR19 G: the form of Logistique and Admin (the screen does not offer it to other roles). PATCH sends only what changed, and `zones` as the
 * whole list (it replaces the previous one). A 400 on a field is shown on that field; a busy server (409) wrote nothing and offers to send the
 * same body again. Replay is by state: no key.
 */
export function EditForm({
  profile,
  zones,
  onSaved,
}: {
  profile: DriverProfile;
  zones: Zone[];
  onSaved: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail");
  const vehicles = useTranslations("backoffice.drivers.vehicles");
  const locale = useLocale() as Locale;
  const { client, reload: reloadSession } = useSession();
  const [form, setForm] = useState<DriverForm>(() => formFromProfile(profile));
  const [errors, setErrors] = useState<Partial<Record<FormField, true>>>({});
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<DriverProfileChange | null>(null);
  const sending = useRef(false);

  // The zones to offer: the active ones, and the switched-off ones the driver still has (so they can be taken off).
  const offered = zones
    .filter((z) => z.active || profile.zones.includes(z.id))
    .sort((a, b) => zoneLabel(a, locale).localeCompare(zoneLabel(b, locale), locale));

  const send = async (body: DriverProfileChange) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setOutcome(null);
    setErrors({});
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
        setErrors(Object.fromEntries(named.map((f) => [f, true])));
        if (answer.fields.includes("form")) setOutcome("form");
        setPending(null);
        return;
      }
      default:
        setOutcome(answer.status);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = patchBody(profile, form);
    if (body === null) {
      setErrors({});
      setPending(null);
      setOutcome("noChange");
      return;
    }
    void send(body);
  };

  const toggle = (id: string) =>
    setForm((f) => ({
      ...f,
      zones: f.zones.includes(id) ? f.zones.filter((z) => z !== id) : [...f.zones, id],
    }));

  return (
    <Card as="section" aria-labelledby="edit-title" className="flex flex-col gap-4">
      <h2 id="edit-title" className="text-h4">
        {t("edit.title")}
      </h2>
      <form onSubmit={submit} noValidate className="flex flex-col gap-5">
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
                label={`${zoneLabel(zone, locale)}${zone.active ? "" : ` ${t("zoneInactive")}`}`}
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

        <div className="grid items-start gap-4 sm:grid-cols-3">
          <Field
            label={t("edit.vehicle")}
            error={errors.vehicle_kind ? t("edit.errors.vehicle_kind") : undefined}
          >
            <Select
              value={form.vehicle}
              onChange={(e) => setForm({ ...form, vehicle: e.target.value as VehicleKind | "" })}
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
            label={t("edit.insurance")}
            hint={t("edit.dateHint")}
            error={errors.insurance_until ? t("edit.errors.insurance_until") : undefined}
          >
            <Input
              type="date"
              value={form.insurance}
              onChange={(e) => setForm({ ...form, insurance: e.target.value })}
            />
          </Field>
          <Field
            label={t("edit.inspection")}
            hint={t("edit.dateHint")}
            error={errors.inspection_until ? t("edit.errors.inspection_until") : undefined}
          >
            <Input
              type="date"
              value={form.inspection}
              onChange={(e) => setForm({ ...form, inspection: e.target.value })}
            />
          </Field>
        </div>

        {outcome === "noChange" ? <Alert tone="info">{t("edit.noChange")}</Alert> : null}
        {outcome && outcome !== "noChange" ? (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {t(`edit.errors.${outcome}`)}
              {pending && (outcome === "busy" || outcome === "unavailable") ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void send(pending)}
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
