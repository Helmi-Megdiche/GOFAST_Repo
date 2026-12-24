"use client";

import { useLocale, useTranslations } from "next-intl";
import { Button, Field, Input, Select, cn } from "@fastgo/ui";
import { VEHICLE_KINDS, type DriverItem, type VehicleKind } from "@/lib/drivers";
import { ltrNumber } from "../format";
import type { FieldErrors, VehicleField, VehicleForm } from "@/lib/vehicles";

const DATES = ["insurance_until", "inspection_until"] as const;

/** A date typed in part (`12/` and nothing more) reads as "" but is not an emptied field: it is refused and nothing is sent. */
export function incompleteDates(container: HTMLElement): FieldErrors {
  const found: FieldErrors = {};
  for (const name of DATES) {
    const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (input?.validity.badInput) found[name] = "dateIncomplete";
  }
  return found;
}

/** The drivers to choose from, or where their read stands. */
export type DriverChoice = { drivers: DriverItem[] | null; failed: boolean; retry: () => void };

/**
 * The fields of a vehicle, for the create dialog and the edit form (GES-03). A driver who already has another vehicle is shown, disabled,
 * with its plate. `current`: the vehicle being edited and its driver, who stays selectable even when the list does not hold them.
 */
export function VehicleFields({
  form,
  errors,
  choice,
  current,
  retired = false,
  columns = false,
  onChange,
}: {
  form: VehicleForm;
  errors: FieldErrors;
  choice: DriverChoice;
  current?: { vehicleId: string; driver: { id: string; name: string } | null };
  /** A vehicle out of service has no driver. */
  retired?: boolean;
  /** Two columns, on a card; one in the dialog. */
  columns?: boolean;
  onChange: (next: Partial<VehicleForm>) => void;
}) {
  const t = useTranslations("backoffice.fleet.form");
  const kinds = useTranslations("backoffice.drivers.vehicles");
  const rtl = useLocale() === "ar";
  // An <option> holds text only: in Arabic a name or a plate is isolated by characters, as <bdi> does elsewhere.
  const apart = (text: string) => (rtl ? `\u2068${text}\u2069` : text);
  const said = (field: VehicleField) => {
    const error = errors[field];
    return error ? t(`errors.${error}`) : undefined;
  };
  const drivers = choice.drivers ?? [];
  const extra = current?.driver && !drivers.some((d) => d.driver_id === current.driver!.id);
  return (
    <div
      className={cn(
        "grid items-start gap-4 text-start",
        columns && "sm:grid-cols-2 lg:grid-cols-3",
      )}
    >
      <Field label={t("kind")} required error={said("kind")}>
        <Select
          value={form.kind}
          onChange={(e) => onChange({ kind: e.target.value as VehicleKind | "" })}
        >
          <option value="" disabled>
            {t("kindChoose")}
          </option>
          {VEHICLE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {kinds(kind)}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t("plate")}
        hint={t.rich("plateHint", { n: ltrNumber })}
        required
        error={said("plate")}
      >
        <Input
          dir="ltr"
          autoComplete="off"
          maxLength={30}
          value={form.plate}
          onChange={(e) => onChange({ plate: e.target.value })}
        />
      </Field>
      <Field label={t("name")} error={said("name")}>
        <Input
          dir="auto"
          autoComplete="off"
          maxLength={60}
          value={form.name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </Field>
      {retired ? null : (
        <div className="flex min-w-0 flex-col items-start gap-2">
          <Field label={t("driver")} error={said("driver_id")} className="w-full">
            <Select value={form.driverId} onChange={(e) => onChange({ driverId: e.target.value })}>
              <option value="">{t("driverNone")}</option>
              {extra ? (
                <option value={current!.driver!.id}>{apart(current!.driver!.name)}</option>
              ) : null}
              {drivers.map((d) => {
                const other = d.vehicle && d.vehicle.id !== current?.vehicleId ? d.vehicle : null;
                return (
                  <option key={d.driver_id} value={d.driver_id} disabled={other !== null}>
                    {other === null
                      ? apart(d.name)
                      : other.plate
                        ? t("driverHas", { name: apart(d.name), plate: apart(other.plate) })
                        : t("driverHasNoPlate", { name: apart(d.name) })}
                  </option>
                );
              })}
            </Select>
          </Field>
          {choice.failed ? (
            <p role="alert" className="flex flex-wrap items-center gap-2 text-2xs text-danger">
              {t("driversError")}
              <Button type="button" size="sm" variant="secondary" onClick={choice.retry}>
                {t("retry")}
              </Button>
            </p>
          ) : choice.drivers === null ? (
            <p role="status" className="text-2xs text-muted">
              {t("driversLoading")}
            </p>
          ) : null}
        </div>
      )}
      {(
        [
          ["insurance_until", "insurance"],
          ["inspection_until", "inspection"],
        ] as const
      ).map(([name, key]) => (
        <Field key={name} label={t(key)} hint={t("dateHint")} error={said(name)}>
          <Input
            type="date"
            name={name}
            max="9999-12-31"
            value={form[key]}
            onChange={(e) => onChange({ [key]: e.target.value })}
          />
        </Field>
      ))}
    </div>
  );
}
