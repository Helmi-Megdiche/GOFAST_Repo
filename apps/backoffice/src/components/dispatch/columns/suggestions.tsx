"use client";

import { useId, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Avatar, Badge, Button, Card, Icon, Ltr, type IconName } from "@fastgo/ui";
import { formatPhone, type BackofficeRole } from "@fastgo/domain";
import {
  actionsOf,
  approvalOf,
  cashTotal,
  distanceOf,
  fetchDrivers,
  formatKm,
  isInformation,
  type DispatchDriver,
  type DriverCash,
  type Via,
} from "@/lib/dispatch";
import { suggestions, type Suggestion } from "@/lib/dispatch-columns";
import { DateTime, Money } from "../../format";
import { Loading, ReadError } from "../../orders/read-states";
import { useRead } from "../../orders/use-read";
import { CashFigures } from "../cash-figures";
import { ReasonBadges } from "../drivers-panel";

type Choose = (driver: DispatchDriver, via: Via, cash?: DriverCash) => void;

/** The drivers of one order (BO-06): the first that can be offered is open, the others fold their details. */
export function Suggestions({
  orderId,
  role,
  holderId,
  busy,
  onChoose,
}: {
  orderId: string;
  role: BackofficeRole | null;
  holderId: string | null;
  busy: boolean;
  onChoose: Choose;
}) {
  const t = useTranslations("backoffice.dispatch.drivers");
  const panel = useTranslations("backoffice.dispatch");
  const { answer, reload } = useRead((client) => fetchDrivers(client, orderId), orderId);
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status === "forbidden") return <p className="text-muted">{t("forbidden")}</p>;
  if (answer.status === "notAssignable") return <p className="text-muted">{t("notAssignable")}</p>;
  if (answer.status === "notFound") return <p className="text-muted">{t("notFound")}</p>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={panel("retry")} onRetry={reload} />;
  if (answer.drivers.length === 0) return <p className="text-muted">{t("empty")}</p>;
  const list = suggestions(answer.drivers, role);
  const first = list[0]?.kind === "offer" ? list[0].driver.driver_id : null;
  return (
    // `shrink-0`: the column scrolls, the card never squeezes.
    <Card flush className="shrink-0">
      <ul aria-label={t("list")}>
        {list.map((suggestion) => (
          <Driver
            key={suggestion.driver.driver_id}
            {...suggestion}
            first={suggestion.driver.driver_id === first}
            role={role}
            holds={suggestion.driver.driver_id === holderId}
            busy={busy}
            onChoose={onChoose}
          />
        ))}
      </ul>
    </Card>
  );
}

function Driver({
  driver,
  kind,
  first,
  role,
  holds,
  busy,
  onChoose,
}: Suggestion & {
  first: boolean;
  role: BackofficeRole | null;
  holds: boolean;
  busy: boolean;
  onChoose: Choose;
}) {
  const t = useTranslations("backoffice.dispatch.drivers");
  const s = useTranslations("backoffice.dispatch.suggestions");
  const reasons = useTranslations("backoffice.dispatch.reasons");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const locale = useLocale() as Locale;
  const [open, setOpen] = useState(false);
  const details = useId();
  const actions = actionsOf(driver);
  const approval = approvalOf(driver, role);
  const approve = approval?.kind === "approve" ? approval : null;
  const distance = distanceOf(driver);
  const why = driver.reasons.filter((r) => !isInformation(r));
  const { cash } = driver;
  // R304 D8: over the ceiling the figures are part of the refusal, never folded away.
  const over = cash !== null && cash !== undefined && cashTotal(cash) > cash.ceiling_millimes;

  const where = distance
    ? t.rich(distance.precision === "pin" ? "distancePin" : "distanceZone", {
        n: (chunks) => <Ltr>{chunks}</Ltr>,
        km: formatKm(distance.meters, locale),
      })
    : null;

  return (
    <li className="flex flex-col gap-2 border-b border-row-line p-3 last:border-b-0">
      <div className="flex items-center gap-2">
        <span aria-hidden="true">
          <Avatar name={driver.name} tone={first ? "navy" : "neutral"} />
        </span>
        <p className="flex min-w-0 flex-1 flex-col">
          <span className="font-semibold">
            <bdi>{driver.name}</bdi>
          </span>
          {driver.vehicle_kind ? (
            <span className="text-xs text-muted">{vehicles(driver.vehicle_kind)}</span>
          ) : null}
        </p>
        {first ? (
          <Badge tone="success" className="rounded-md! whitespace-normal!">
            {s("first")}
          </Badge>
        ) : kind === "call" ? (
          <Badge tone="warning">{s("toCall")}</Badge>
        ) : kind === "offer" ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            aria-label={t("offerAria", { name: driver.name })}
            onClick={() => onChoose(driver, "app")}
          >
            {t("offer")}
          </Button>
        ) : null}
      </div>

      {first ? (
        <ul className="flex flex-col gap-1 text-sm">
          {where ? <Fact icon="pin">{where}</Fact> : null}
          <Fact icon="list">{t("missions", { count: driver.active_missions })}</Fact>
          {cash ? (
            <Fact icon="cash">
              {s.rich("cash", {
                held: () => <Money millimes={cash.held_millimes} />,
                ceiling: () => <Money millimes={cash.ceiling_millimes} />,
              })}
            </Fact>
          ) : null}
        </ul>
      ) : (
        <p className="flex flex-wrap gap-x-3 text-sm text-muted">
          {where ? <span>{where}</span> : null}
          <span>{t("missions", { count: driver.active_missions })}</span>
        </p>
      )}
      {why.length > 0 || holds || driver.reasons.includes("onLeave") ? (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-sm font-medium">
          {why.map((r) => (
            <li key={r} className={kind === "out" ? "text-danger" : "text-warning"}>
              {reasons(r)}
            </li>
          ))}
          {driver.reasons.includes("onLeave") ? (
            <li className="text-warning">{reasons("onLeave")}</li>
          ) : null}
          {holds ? (
            <li>
              <Badge tone="neutral">{t("hasParcels")}</Badge>
            </li>
          ) : null}
        </ul>
      ) : null}
      {over && !open ? <CashFigures cash={cash} /> : null}
      {approval?.kind === "managerOnly" ? (
        <p className="text-sm font-medium">{t("managerOnly")}</p>
      ) : null}

      {first ? (
        // The only filled button of the view.
        <Button
          fullWidth
          disabled={busy}
          aria-label={t("offerAria", { name: driver.name })}
          className="h-auto! min-h-11 py-1 whitespace-normal!"
          onClick={() => onChoose(driver, "app")}
        >
          {/* isolated (FSI, PDI): the dot of "Sami T." stays with the name in Arabic */}
          {t("offerAria", { name: `\u2068${driver.name}\u2069` })}
        </Button>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {approve?.offer ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            aria-label={t("approveOfferAria", { name: driver.name })}
            onClick={() => onChoose(driver, "app", approve.cash)}
          >
            {t("approveOffer")}
          </Button>
        ) : null}
        {actions.call || approve?.call ? (
          <Button
            as="a"
            size="sm"
            variant="secondary"
            href={`tel:${driver.phone}`}
            aria-label={t("callAria", { name: driver.name })}
          >
            {t("call")}
          </Button>
        ) : null}
        {actions.phone ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={t("phoneAria", { name: driver.name })}
            onClick={() => onChoose(driver, "phone")}
          >
            {t("phone")}
          </Button>
        ) : null}
        {approve ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={t("approvePhoneAria", { name: driver.name })}
            onClick={() => onChoose(driver, "phone", approve.cash)}
          >
            {t("approvePhone")}
          </Button>
        ) : null}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={details}
          aria-label={s("detailsAria", { name: driver.name })}
          onClick={() => setOpen((value) => !value)}
          className="ms-auto inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-sm px-1 text-sm font-medium text-muted underline focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {s("details")}
        </button>
      </div>
      <div id={details} hidden={!open} className="flex flex-col gap-2">
        {open ? (
          <>
            <ReasonBadges reasons={driver.reasons} />
            <div className="flex flex-col gap-1 text-sm text-muted">
              <p>
                {driver.vehicle_kind
                  ? t("vehicle", { vehicle: vehicles(driver.vehicle_kind) })
                  : t("vehicleNone")}
              </p>
              <p>{t("vehicleNote")}</p>
              <p>
                {driver.last_seen_at
                  ? t.rich("lastSeen", {
                      date: () => <DateTime value={driver.last_seen_at ?? ""} />,
                    })
                  : t("lastSeenNone")}
              </p>
              <p>
                {driver.position_at
                  ? t.rich("position", {
                      date: () => <DateTime value={driver.position_at ?? ""} />,
                    })
                  : t("positionNone")}
              </p>
              <p>
                <Ltr>{formatPhone(driver.phone) || driver.phone}</Ltr>
              </p>
            </div>
            {cash ? <CashFigures cash={cash} /> : null}
          </>
        ) : null}
      </div>
    </li>
  );
}

function Fact({ icon, children }: { icon: IconName; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <Icon name={icon} size="sm" className="mt-0.5 text-muted" />
      <span>{children}</span>
    </li>
  );
}
