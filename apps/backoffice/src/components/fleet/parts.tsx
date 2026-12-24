"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge, Ltr, type BadgeTone } from "@fastgo/ui";
import type { components } from "@fastgo/contract";
import { Link } from "@/i18n/navigation";
import { formatKm, litresText } from "@/lib/fleet-write";
import type { Maintenance } from "@/lib/maintenance";
import { fetchAllVehicles, type Vehicle } from "@/lib/vehicles";
import { DateOnly, Name } from "../format";
import { LINK } from "../merchants/shared";
import { useRead } from "../orders/use-read";

type VehicleRef = components["schemas"]["VehicleRef"];

export function Km({ value }: { value: number }) {
  const t = useTranslations("backoffice.fleet");
  const locale = useLocale() as Locale;
  return (
    <span className="whitespace-nowrap tabular-nums">
      {t.rich("km", { value: formatKm(value, locale), n: (chunks) => <Ltr>{chunks}</Ltr> })}
    </span>
  );
}

export function Litres({ ml }: { ml: number }) {
  const t = useTranslations("backoffice.fleet");
  const locale = useLocale() as Locale;
  return (
    <span className="whitespace-nowrap">
      {t.rich("litres", { value: litresText(ml, locale), n: (chunks) => <Ltr>{chunks}</Ltr> })}
    </span>
  );
}

const useVehicleName = () => {
  const t = useTranslations("backoffice.fleet");
  const kinds = useTranslations("backoffice.drivers.vehicles");
  return (v: VehicleRef & { kind?: Vehicle["kind"] }) =>
    v.name ?? (v.kind ? kinds(v.kind) : t("unnamed"));
};

/** A vehicle in a table cell: its name (a link to its page where the role reads the fleet) and its plate under it. */
export function VehicleCell({ vehicle, link = true }: { vehicle: VehicleRef; link?: boolean }) {
  const t = useTranslations("backoffice.fleet");
  const name = useVehicleName();
  return (
    <span className="inline-flex min-w-0 flex-col group-data-stacked/table:@max-[600px]:items-end">
      {link ? (
        <Link href={`/flotte/${vehicle.id}`} className={LINK}>
          <Name>{name(vehicle)}</Name>
        </Link>
      ) : (
        <Name>{name(vehicle)}</Name>
      )}
      <span className="text-2xs text-muted">
        {vehicle.plate ? (
          <Ltr mono className="whitespace-nowrap">
            {vehicle.plate}
          </Ltr>
        ) : (
          t("plateMissing")
        )}
      </span>
    </span>
  );
}

/** Every vehicle, for a choice or a filter. Not read when the role may not read the fleet. */
export function useVehicleChoices(enabled: boolean) {
  const { answer, reload } = useRead(
    async (client) => (enabled ? fetchAllVehicles(client) : { status: "skipped" as const }),
    `fleet:all-vehicles:${enabled}`,
  );
  return {
    vehicles: answer?.status === "ok" ? answer.vehicles : null,
    failed: answer !== null && answer.status !== "ok" && answer.status !== "skipped",
    reload,
  };
}

/** The options of a vehicle select. `current` stays selectable while the list is read. */
export function VehicleOptions({
  vehicles,
  current,
}: {
  vehicles: Vehicle[] | null;
  current?: VehicleRef | null;
}) {
  const t = useTranslations("backoffice.fleet");
  const name = useVehicleName();
  const rtl = useLocale() === "ar";
  // An <option> holds text only: names and plates are isolated by characters.
  const apart = (text: string) => (rtl ? `\u2068${text}\u2069` : text);
  const text = (v: VehicleRef & { kind?: Vehicle["kind"]; in_service?: boolean }) => {
    const label = [apart(name(v)), v.plate ? apart(v.plate) : null].filter(Boolean).join(" · ");
    return v.in_service === false ? t("vehicleRetired", { vehicle: label }) : label;
  };
  const list = vehicles ?? [];
  return (
    <>
      {current && !list.some((v) => v.id === current.id) ? (
        <option value={current.id}>{text(current)}</option>
      ) : null}
      {list.map((v) => (
        <option key={v.id} value={v.id}>
          {text(v)}
        </option>
      ))}
    </>
  );
}

const STATE_TONE: Record<Maintenance["state"], BadgeTone> = {
  planned: "neutral",
  soon: "warning",
  overdue: "danger",
  done: "success",
};

export function MaintenanceBadge({ state }: { state: Maintenance["state"] }) {
  const t = useTranslations("backoffice.fleet.maintenance.state");
  return <Badge tone={STATE_TONE[state]}>{t(state)}</Badge>;
}

/** The day and the km a maintenance is due (or was done), those it has. */
export function When({ day, km }: { day: string | null; km: number | null }) {
  return (
    <span className="inline-flex flex-col group-data-stacked/table:@max-[600px]:items-end">
      {day ? (
        <span className="whitespace-nowrap">
          <DateOnly value={day} style="mediumDate" />
        </span>
      ) : null}
      {km !== null ? <Km value={km} /> : null}
      {!day && km === null ? <span aria-hidden="true">–</span> : null}
    </span>
  );
}

/**
 * The result of a write, said and given the focus: the button that had it is gone with the dialog or the row. Always in the page, so that
 * its text is announced when it arrives. `seq` changes on each write, also when the words are the same.
 */
export function Notice({ text, seq }: { text: ReactNode; seq: number }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (seq) ref.current?.focus();
  }, [seq]);
  return (
    <p
      ref={ref}
      role="status"
      tabIndex={-1}
      className={
        text ? "rounded-lg bg-success-light px-3.5 py-3 text-sm text-alert-success" : "sr-only"
      }
    >
      {text}
    </p>
  );
}
