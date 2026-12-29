"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button, Chip, Field, Icon, Input, Select } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { todayTunis } from "@/lib/dates";
import { SERVICES } from "@/lib/dispatch-filters";
import {
  ORDER_STATUSES,
  parseOrderFilters,
  toggleLate,
  toggleStatus,
  withFilters,
  type OrderFilters,
} from "@/lib/order-filters";
import { hasFilters, isView, toggleNoDriver, toggleView, type OrderView } from "@/lib/order-views";
import { zoneOptions, type fetchCatalog } from "@/lib/phone-order";
import { FilterError, FilterLine, FilterMenu, FilterReset } from "../filter-line";
import { DateOnly } from "../format";

const SMALL = "h-9! text-xs!";
const LIST = `${SMALL} ps-2.5! pe-7!`;
/** Narrower than the shared chip, so the line holds at 1280 px. */
const CHIP = "px-2!";

/**
 * BO4 (A02): the filters on one line. The view chips, "En retard", the offer and the zone apply at once; the two dates (behind one
 * control) and the tracking number apply with their button. The address is the source of truth.
 */
export function OrderFilterLine({
  filters,
  catalog,
  onChange,
}: {
  filters: OrderFilters;
  /** GET /v1/services; null while it is read. */
  catalog: Awaited<ReturnType<typeof fetchCatalog>> | null;
  onChange: (next: OrderFilters) => void;
}) {
  const t = useTranslations("backoffice.orders.list");
  const status = useTranslations("orders.status");
  const offers = useTranslations("offers");
  const phoneOrder = useTranslations("backoffice.orders.phoneOrder");
  const locale = useLocale() as Locale;
  const trackingId = useId();
  const rangeId = useId();
  const zonesId = useId();
  const [menu, setMenu] = useState<"status" | "dates" | null>(null);
  const datesBox = useRef<HTMLDivElement>(null);
  const zones =
    catalog?.status === "ok"
      ? zoneOptions(catalog.catalog.zones, locale, (name, governorate) =>
          phoneOrder("zoneLabel", { name, governorate }),
        )
      : [];
  const zonesFailed = catalog !== null && catalog.status !== "ok";
  // A zone of the address that the list does not hold still shows as chosen, so the list never looks unfiltered.
  const unlisted = filters.zone !== null && !zones.some((z) => z.id === filters.zone);

  // The fields follow the address. A chip or a list leaves what is typed and not applied.
  const held = {
    from: filters.from ?? "",
    to: filters.to ?? "",
    tracking: filters.tracking ?? filters.trackingRaw ?? "",
    error: filters.errors.tracking,
  };
  const seen = JSON.stringify(held);
  const [typed, setTyped] = useState({ ...held, seen });
  if (typed.seen !== seen) setTyped({ ...held, seen });
  const type = (change: Partial<typeof held>) => setTyped((now) => ({ ...now, ...change }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const query = new URLSearchParams();
    if (typed.from) query.set("from", typed.from);
    if (typed.to) query.set("to", typed.to);
    if (typed.tracking) query.set("tracking", typed.tracking);
    const parsed = parseOrderFilters(query);
    // A malformed tracking number is not written to the address: the field says why and nothing changes.
    if (parsed.errors.tracking) {
      type({ error: true });
      return;
    }
    if (menu === "dates") {
      setMenu(null);
      datesBox.current?.querySelector("button")?.focus();
    }
    onChange(withFilters(filters, { from: parsed.from, to: parsed.to, tracking: parsed.tracking }));
  };
  const reset = () => {
    // What was typed and not applied is cleared too, also when the address held none of it.
    setTyped({ from: "", to: "", tracking: "", error: false, seen });
    setMenu(null);
    onChange(
      withFilters(filters, {
        status: [],
        from: null,
        to: null,
        tracking: null,
        late: false,
        service: null,
        zone: null,
        unassigned: false,
      }),
    );
  };

  const view = (name: OrderView) => (
    <Chip
      className={CHIP}
      aria-pressed={isView(filters, name)}
      onClick={() => onChange(toggleView(filters, name))}
    >
      {t(`views.${name}`)}
    </Chip>
  );
  // The year is said only when it is not this one.
  const year = todayTunis().slice(0, 4);
  const day = (value: string) => (
    <DateOnly value={value} style={value.startsWith(year) ? "shortDate" : "mediumDate"} />
  );
  const { from, to } = filters;
  const range =
    from && to
      ? t.rich("datesRange", { from: () => day(from), to: () => day(to) })
      : from
        ? t.rich("datesFrom", { date: () => day(from) })
        : to
          ? t.rich("datesTo", { date: () => day(to) })
          : t("dates");
  // The states picked one by one, not through a view chip.
  const byState =
    filters.status.length > 0 &&
    !(["inProgress", "toConfirm", "delivered", "failed"] as const).some((v) => isView(filters, v));

  return (
    <FilterLine label={t("filtersLabel")}>
      <form onSubmit={submit} noValidate className="contents">
        <div role="group" aria-label={t("viewsLabel")} className="contents">
          {view("inProgress")}
          {view("toConfirm")}
          <Chip aria-pressed={filters.unassigned} onClick={() => onChange(toggleNoDriver(filters))}>
            {t("unassigned")}
          </Chip>
          <Chip
            className={CHIP}
            aria-pressed={filters.late}
            onClick={() => onChange(toggleLate(filters))}
          >
            {t("late")}
          </Chip>
          {view("delivered")}
          {view("failed")}
        </div>
        <FilterMenu
          open={menu === "status"}
          onOpenChange={(open) => setMenu(open ? "status" : null)}
          text={
            !byState
              ? t("statusLabel")
              : filters.status.length === 1
                ? t("statusOne", { state: status(filters.status[0]!) })
                : t("statusSeveral", { count: filters.status.length })
          }
          panelLabel={t("statusLabel")}
          active={byState}
        >
          <div className="flex w-72 max-w-full flex-wrap gap-2">
            {ORDER_STATUSES.map((s) => (
              <Chip
                key={s}
                aria-pressed={filters.status.includes(s)}
                onClick={() => onChange(toggleStatus(filters, s))}
              >
                {status(s)}
              </Chip>
            ))}
          </div>
        </FilterMenu>
        <div className={filters.zone ? "w-32" : "w-18 rtl:w-20"}>
          <Select
            aria-label={t("zone")}
            aria-describedby={zonesFailed ? zonesId : undefined}
            className={LIST}
            value={filters.zone ?? ""}
            onChange={(e) => onChange(withFilters(filters, { zone: e.target.value || null }))}
          >
            {/* Closed with nothing chosen it reads "Zone"; open, the empty choice says what it gives. */}
            <option value="" hidden>
              {t("zone")}
            </option>
            <option value="">{t("zoneAll")}</option>
            {unlisted ? (
              <option value={filters.zone!}>
                {catalog === null ? t("zoneLoading") : t("zoneUnlisted")}
              </option>
            ) : null}
            {zones.map((z) => (
              <option key={z.id} value={z.id}>
                {z.label}
              </option>
            ))}
          </Select>
        </div>
        <div className={filters.service ? "w-28" : "w-22"}>
          <Select
            aria-label={t("offer")}
            className={LIST}
            value={filters.service ?? ""}
            onChange={(e) =>
              onChange(
                withFilters(filters, {
                  service: SERVICES.find((s) => s === e.target.value) ?? null,
                }),
              )
            }
          >
            <option value="" hidden>
              {t("offer")}
            </option>
            <option value="">{t("offerAll")}</option>
            {SERVICES.map((s) => (
              <option key={s} value={s}>
                {offers(`${s}.name`)}
              </option>
            ))}
          </Select>
        </div>
        <div ref={datesBox}>
          <FilterMenu
            open={menu === "dates"}
            onOpenChange={(open) => setMenu(open ? "dates" : null)}
            text={range}
            icon="cal"
            panelLabel={t("dates")}
            active={from !== null || to !== null}
            describedBy={filters.errors.range ? rangeId : undefined}
          >
            <div className="flex w-52 flex-col gap-3">
              <Field label={t("from")}>
                <RangeInput
                  value={typed.from}
                  errorId={filters.errors.range ? rangeId : null}
                  onChange={(value) => type({ from: value })}
                />
              </Field>
              <Field label={t("to")}>
                <Input
                  type="date"
                  value={typed.to}
                  onChange={(e) => type({ to: e.target.value })}
                />
              </Field>
              <Button type="submit" variant="secondary" size="sm">
                {t("applyDates")}
              </Button>
            </div>
          </FilterMenu>
        </div>
        <div className="relative w-34">
          <Input
            dir="ltr"
            aria-label={t("tracking")}
            aria-describedby={typed.error ? trackingId : undefined}
            invalid={typed.error}
            value={typed.tracking}
            placeholder="FG-XXXX-XXXX"
            autoComplete="off"
            className={`${SMALL} ps-1.5! pe-6!`}
            onChange={(e) => type({ tracking: e.target.value })}
          />
          {/* The field is left to right in every language: its button stays at the end the text runs to. */}
          <span dir="ltr" className="absolute inset-0 flex justify-end pointer-events-none">
            <button
              type="submit"
              aria-label={t("apply")}
              title={t("apply")}
              className="pointer-events-auto flex w-6 cursor-pointer items-center justify-center rounded-md text-muted hover:text-ink"
            >
              <Icon name="search" size="sm" />
            </button>
          </span>
        </div>
        {hasFilters(filters) ? (
          <FilterReset iconOnly onReset={reset}>
            {t("reset")}
          </FilterReset>
        ) : null}
        {typed.error ? <FilterError id={trackingId}>{t("trackingInvalid")}</FilterError> : null}
        {filters.errors.range ? <FilterError id={rangeId}>{t("rangeInvalid")}</FilterError> : null}
        {zonesFailed ? (
          <p id={zonesId} className="basis-full text-2xs text-muted">
            {t("zonesError")}
          </p>
        ) : null}
      </form>
    </FilterLine>
  );
}

/** The first date, marked when the range of the address is reversed. `Field` gives it its id. */
function RangeInput({
  id,
  value,
  errorId,
  onChange,
}: {
  id?: string;
  value: string;
  errorId: string | null;
  onChange: (value: string) => void;
}) {
  return (
    <Input
      id={id}
      type="date"
      value={value}
      aria-invalid={errorId ? true : undefined}
      aria-describedby={errorId ?? undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
