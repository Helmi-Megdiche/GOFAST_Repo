"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Checkbox, Field, Input } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import { todayTunis } from "@/lib/dates";
import { createDocumentKeys } from "@/lib/documents";
import { fetchExpenses } from "@/lib/expenses";
import { NO_EXPENSE_FILTERS, expenseSearch, maintenanceSearch } from "@/lib/fleet-view";
import { formatKm, type FleetErrors } from "@/lib/fleet-write";
import { fetchMaintenance } from "@/lib/maintenance";
import {
  addMileage,
  fetchMileage,
  mileageBody,
  removeMileage,
  REASON_MAX,
  type MileageForm,
  type MileageReading,
} from "@/lib/mileage";
import type { Vehicle } from "@/lib/vehicles";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, Money } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useCheckList } from "../use-check-list";
import { FormDialog, useFieldError, useFleetWrite } from "./form-dialog";
import { Km, MaintenanceBadge, Notice, When } from "./parts";

/** The lists of a vehicle's page are short: maintenance and expenses are whole on their tabs, older readings are loaded here. */
const SHORT = 5;
/** The readings of one "load more". */
const MORE = 20;

/** GES-07: the mileage, the maintenance to do and the latest expenses of one vehicle. */
export function VehicleCards({
  vehicle,
  writes,
  onChanged,
}: {
  vehicle: Vehicle;
  writes: boolean;
  onChanged: () => void;
}) {
  // A reading added or removed changes what is overdue: the maintenance is read again.
  const [readings, setReadings] = useState(0);
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <MileageCard
        vehicle={vehicle}
        writes={writes}
        onChanged={() => {
          setReadings((n) => n + 1);
          onChanged();
        }}
      />
      <MaintenanceCard vehicleId={vehicle.id} version={readings} />
      <ExpensesCard vehicleId={vehicle.id} />
    </div>
  );
}

function Section({
  id,
  title,
  action,
  className,
  children,
}: {
  id: string;
  title: string;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card
      as="section"
      aria-labelledby={id}
      className={`flex min-w-0 flex-col gap-3 ${className ?? ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </Card>
  );
}

function MileageCard({
  vehicle,
  writes,
  onChanged,
}: {
  vehicle: Vehicle;
  writes: boolean;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.fleet.mileage");
  const fleet = useTranslations("backoffice.fleet");
  const { answer, reload, refresh } = useRead(
    (client) => fetchMileage(client, vehicle.id, SHORT),
    `mileage:${vehicle.id}`,
  );
  const [keys] = useState(() => createDocumentKeys());
  const { held, check } = useCheckList({ read: answer?.status === "ok", reload });
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<MileageReading | null>(null);
  const [done, setDone] = useState<{ what: "added" | "removed"; seq: number } | null>(null);
  const changed = (read: () => void = refresh) => {
    read();
    onChanged();
  };
  const said = (what: "added" | "removed") => {
    setDone((d) => ({ what, seq: (d?.seq ?? 0) + 1 }));
    changed();
  };
  return (
    <Section
      id="mileage-title"
      title={t("title")}
      action={
        writes ? (
          <Button
            size="sm"
            variant="secondary"
            aria-disabled={held || undefined}
            onClick={() => {
              if (held) return;
              setDone(null);
              setAdding(true);
            }}
          >
            {t("add")}
          </Button>
        ) : null
      }
    >
      <Notice seq={done?.seq ?? 0} text={done ? t(done.what) : null} />
      <p className="flex flex-wrap items-baseline gap-x-3" data-testid="mileage-current">
        {vehicle.mileage_km === null || vehicle.mileage_on === null ? (
          <span className="text-muted">{t("none")}</span>
        ) : (
          <>
            <span className="text-h3 text-ink">
              <Km value={vehicle.mileage_km} />
            </span>
            <span className="text-2xs text-muted">
              {t.rich("readOn", {
                date: () => <DateOnly value={vehicle.mileage_on!} style="mediumDate" />,
              })}
            </span>
          </>
        )}
      </p>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={fleet("retry")} onRetry={reload} />
      ) : answer.items.length === 0 ? null : (
        <ReadingList
          vehicleId={vehicle.id}
          answer={answer}
          writes={writes}
          onRemove={(reading) => {
            setDone(null);
            setRemoving(reading);
          }}
        />
      )}
      {adding ? (
        <MileageDialog
          vehicleId={vehicle.id}
          currentKm={vehicle.mileage_km}
          keys={keys}
          onClose={(stale, lost) => {
            setAdding(false);
            if (stale) changed(lost ? check : refresh);
          }}
          onSaved={() => {
            setAdding(false);
            said("added");
          }}
        />
      ) : null}
      {removing ? (
        <RemoveReading
          vehicleId={vehicle.id}
          reading={removing}
          onClose={(stale) => {
            setRemoving(null);
            if (stale) changed();
          }}
          onRemoved={() => {
            setRemoving(null);
            said("removed");
          }}
        />
      ) : null}
    </Section>
  );
}

function ReadingList({
  vehicleId,
  answer,
  writes,
  onRemove,
}: {
  vehicleId: string;
  answer: Extract<ListAnswer<MileageReading>, { status: "ok" }>;
  writes: boolean;
  onRemove: (reading: MileageReading) => void;
}) {
  const t = useTranslations("backoffice.fleet.mileage");
  const fleet = useTranslations("backoffice.fleet");
  const locale = useLocale() as Locale;
  const paged = usePagedList<MileageReading>(answer, (client, cursor) =>
    fetchMileage(client, vehicleId, MORE, cursor),
  );
  return (
    <>
      <ul aria-label={t("last")} className="flex flex-col divide-y divide-row-line">
        {paged.items.map((reading) => (
          <li
            key={`${reading.source}:${reading.id}`}
            data-reading={reading.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm"
          >
            <span className="whitespace-nowrap">
              <DateOnly value={reading.read_on} style="mediumDate" />
            </span>
            <span className="text-2xs text-muted">{t(`sources.${reading.source}`)}</span>
            <span className="ms-auto font-semibold text-ink">
              <Km value={reading.km} />
            </span>
            {reading.can_remove && writes ? (
              <Button
                size="sm"
                variant="danger"
                aria-label={t("removeOf", { km: formatKm(reading.km, locale) })}
                onClick={() => onRemove(reading)}
              >
                {fleet("actions.remove")}
              </Button>
            ) : null}
            {reading.replacement ? (
              <p className="w-full min-w-0 break-words text-2xs text-muted">
                {t.rich("replacedLine", {
                  km: () => <Km value={reading.replacement!.previous_km} />,
                  reason: () => <bdi>{reading.replacement!.reason}</bdi>,
                })}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      {paged.hasMore || paged.items.length > SHORT ? (
        // the footer has the padding of a list that fills its card
        <div className="-mx-5">
          <MoreFooter
            count={paged.items.length}
            hasMore={paged.hasMore}
            busy={paged.busy}
            failed={paged.failed}
            onMore={() => void paged.more()}
          />
        </div>
      ) : null}
    </>
  );
}

function MileageDialog({
  vehicleId,
  currentKm,
  keys,
  onClose,
  onSaved,
}: {
  vehicleId: string;
  currentKm: number | null;
  keys: ReturnType<typeof createDocumentKeys>;
  /** `lost`: a creation whose answer never came, so the list is read again in sight. */
  onClose: (stale: boolean, lost: boolean) => void;
  onSaved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.mileage");
  const actions = useTranslations("backoffice.fleet.actions");
  const locale = useLocale() as Locale;
  const [today] = useState(() => todayTunis());
  const [form, setForm] = useState<MileageForm>({ read_on: today, km: "" });
  const write = useFleetWrite();
  const locked = write.unsure;
  const said = useFieldError(write.errors);
  const change = (next: Partial<MileageForm>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };
  async function submit(incomplete: FleetErrors) {
    const made = mileageBody(form, locale, today);
    if ("errors" in made || Object.keys(incomplete).length)
      return write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
    const fingerprint = JSON.stringify([vehicleId, made.body]);
    const answer = await write.run((client) =>
      addMileage(client, vehicleId, made.body, keys.forAttempt(fingerprint)),
    );
    if (answer && (!("failed" in answer) || answer.failed === "refused")) keys.done(fingerprint);
    if (answer && !("failed" in answer)) onSaved();
  }
  const kmError =
    !form.replaced && write.errors.km === "mileageBelowEarlier"
      ? t("belowEarlierHint")
      : said("km");
  const previousError =
    write.errors["replacement.previous_km"] === "mileageBelowEarlier"
      ? t("belowOld")
      : said("replacement.previous_km");
  return (
    <FormDialog
      wide={false}
      title={t("add")}
      submit={actions("add")}
      sending={actions("sending")}
      cancel={actions("cancel")}
      busy={write.busy}
      locked={locked}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => onClose(write.stale.current, locked)}
    >
      <Field label={t("day")} required error={said("read_on")}>
        <Input
          type="date"
          name="read_on"
          max={today}
          dir="ltr"
          value={form.read_on}
          onChange={(e) => change({ read_on: e.target.value })}
        />
      </Field>
      <Checkbox
        label={t("replaced")}
        checked={form.replaced ?? false}
        onChange={(e) =>
          change({
            replaced: e.target.checked,
            previous_km: form.previous_km || (currentKm === null ? "" : String(currentKm)),
          })
        }
      />
      {form.replaced ? (
        <>
          <Field label={t("previousKm")} required error={previousError}>
            <Input
              inputMode="numeric"
              dir="ltr"
              autoComplete="off"
              value={form.previous_km ?? ""}
              onChange={(e) => change({ previous_km: e.target.value })}
            />
          </Field>
          <Field label={t("reason")} required error={said("replacement.reason")}>
            <Input
              maxLength={REASON_MAX}
              autoComplete="off"
              value={form.reason ?? ""}
              onChange={(e) => change({ reason: e.target.value })}
            />
          </Field>
        </>
      ) : null}
      <Field label={t(form.replaced ? "newKm" : "km")} required error={kmError}>
        <Input
          inputMode="numeric"
          dir="ltr"
          autoComplete="off"
          value={form.km}
          onChange={(e) => change({ km: e.target.value })}
        />
      </Field>
    </FormDialog>
  );
}

function RemoveReading({
  vehicleId,
  reading,
  onClose,
  onRemoved,
}: {
  vehicleId: string;
  reading: MileageReading;
  onClose: (stale: boolean) => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.mileage");
  const actions = useTranslations("backoffice.fleet.actions");
  const errors = useTranslations("backoffice.fleet.errors");
  const write = useFleetWrite();
  async function confirm() {
    const answer = await write.run((client) => removeMileage(client, vehicleId, reading.id));
    if (answer && !("failed" in answer)) onRemoved();
  }
  return (
    <ConfirmDialog
      destructive
      open
      title={t("removeTitle")}
      confirm={actions("remove")}
      cancel={actions("cancel")}
      sending={actions("removing")}
      busy={write.busy}
      error={write.problem ? errors(write.problem) : null}
      onConfirm={() => void confirm()}
      onClose={() => onClose(write.stale.current)}
    >
      <p className="font-semibold text-ink">
        <DateOnly value={reading.read_on} style="mediumDate" /> · <Km value={reading.km} />
      </p>
      <p>{t("removeText")}</p>
    </ConfirmDialog>
  );
}

function MaintenanceCard({ vehicleId, version }: { vehicleId: string; version: number }) {
  const t = useTranslations("backoffice.fleet.cards");
  const list = useTranslations("backoffice.fleet.maintenance");
  const fleet = useTranslations("backoffice.fleet");
  const { answer, reload, refresh } = useRead(
    (client) => fetchMaintenance(client, { state: "todo", vehicle_id: vehicleId, limit: SHORT }),
    `vehicle-maintenance:${vehicleId}`,
  );
  useEffect(() => {
    if (version) refresh();
  }, [version, refresh]);
  return (
    <Section id="maintenance-title" title={t("maintenance")}>
      {answer === null ? (
        <Loading>{list("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={list("error")} retry={fleet("retry")} onRetry={reload} />
      ) : answer.items.length === 0 ? (
        <p className="text-muted">{list("empty")}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-row-line">
          {answer.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2 text-sm">
              <bdi className="min-w-0 flex-1 font-medium break-words">{item.work}</bdi>
              <span className="text-2xs text-muted">
                <When day={item.due_on} km={item.due_km} />
              </span>
              <MaintenanceBadge state={item.state} />
            </li>
          ))}
        </ul>
      )}
      <Link
        href={`/flotte?${maintenanceSearch({ done: false, vehicle: vehicleId })}`}
        className={LINK}
      >
        {t("allMaintenance")}
      </Link>
    </Section>
  );
}

function ExpensesCard({ vehicleId }: { vehicleId: string }) {
  const t = useTranslations("backoffice.fleet.cards");
  const list = useTranslations("backoffice.fleet.expenses");
  const fleet = useTranslations("backoffice.fleet");
  const { answer, reload } = useRead(
    (client) => fetchExpenses(client, { vehicle_id: vehicleId, limit: SHORT }),
    `vehicle-expenses:${vehicleId}`,
  );
  return (
    <Section id="expenses-title" title={t("expenses")} className="lg:col-span-2">
      {answer === null ? (
        <Loading>{list("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={list("error")} retry={fleet("retry")} onRetry={reload} />
      ) : answer.items.length === 0 ? (
        <p className="text-muted">{list("empty")}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-row-line">
          {answer.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
              <span className="whitespace-nowrap">
                <DateOnly value={item.spent_on} style="mediumDate" />
              </span>
              <span className="text-muted">{list(`categories.${item.category}`)}</span>
              <span className="ms-auto font-semibold text-ink tabular-nums">
                <Money millimes={item.amount_millimes} />
              </span>
            </li>
          ))}
        </ul>
      )}
      <Link
        href={`/flotte?${expenseSearch({ ...NO_EXPENSE_FILTERS, vehicle: vehicleId })}`}
        className={LINK}
      >
        {t("allExpenses")}
      </Link>
    </Section>
  );
}
