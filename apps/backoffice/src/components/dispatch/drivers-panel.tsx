"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge, Button, Card, Ltr } from "@fastgo/ui";
import { formatPhone, type BackofficeRole } from "@fastgo/domain";
import {
  actionsOf,
  approvalOf,
  distanceOf,
  fetchDrivers,
  formatKm,
  reasonTone,
  type AutoReason,
  type DispatchDriver,
  type DriverCash,
  type DriverReason,
  type Via,
} from "@/lib/dispatch";
import { DateTime } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { CashFigures } from "./cash-figures";

/** The drivers of one order (BO-06): eligible first as the API ranks them, each with the reasons, the vehicle and the last signs of life. */
export function DriversPanel({
  orderId,
  role,
  holderId,
  busy,
  onChoose,
}: {
  orderId: string;
  /** The driver who still has the parcels of this delivery (`held_by` of the queue item). */
  holderId: string | null;
  /** R304 D8: only the logistics manager approves a mission over the cash ceiling. */
  role: BackofficeRole | null;
  /** A request is running: no new choice. */
  busy: boolean;
  /** `cash` is given for an approval over the ceiling: the figures it is given on. */
  onChoose: (driver: DispatchDriver, via: Via, cash?: DriverCash) => void;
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
  return (
    <ul aria-label={t("list")} className="flex flex-col gap-3">
      {answer.drivers.map((driver) => (
        <DriverCard
          key={driver.driver_id}
          driver={driver}
          role={role}
          holds={driver.driver_id === holderId}
          busy={busy}
          onChoose={onChoose}
        />
      ))}
    </ul>
  );
}

function DriverCard({
  driver,
  role,
  holds,
  busy,
  onChoose,
}: {
  driver: DispatchDriver;
  role: BackofficeRole | null;
  holds: boolean;
  busy: boolean;
  onChoose: (driver: DispatchDriver, via: Via, cash?: DriverCash) => void;
}) {
  const t = useTranslations("backoffice.dispatch.drivers");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const actions = actionsOf(driver);
  const approval = approvalOf(driver, role);
  const approve = approval?.kind === "approve" ? approval : null;
  const phone = formatPhone(driver.phone) || driver.phone;
  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-h4">
            <bdi>{driver.name}</bdi>
          </p>
          <Badge tone={driver.eligible ? "success" : "neutral"}>
            {driver.eligible ? t("eligible") : t("notEligible")}
          </Badge>
        </div>
        <ReasonBadges reasons={driver.reasons}>
          {holds ? (
            <li>
              <Badge tone="neutral">{t("hasParcels")}</Badge>
            </li>
          ) : null}
        </ReasonBadges>
        <div className="flex flex-col gap-1 text-sm text-muted">
          <p>
            {driver.vehicle_kind
              ? t("vehicle", { vehicle: vehicles(driver.vehicle_kind) })
              : t("vehicleNone")}
          </p>
          <p>{t("vehicleNote")}</p>
          <p>
            {driver.last_seen_at
              ? t.rich("lastSeen", { date: () => <DateTime value={driver.last_seen_at ?? ""} /> })
              : t("lastSeenNone")}
          </p>
          <p>
            {driver.position_at
              ? t.rich("position", { date: () => <DateTime value={driver.position_at ?? ""} /> })
              : t("positionNone")}
          </p>
          <p>{t("missions", { count: driver.active_missions })}</p>
          <DistanceLine driver={driver} />
          <p>
            <Ltr>{phone}</Ltr>
          </p>
        </div>
        {driver.cash ? <CashFigures cash={driver.cash} /> : null}
        {approval?.kind === "managerOnly" ? (
          <p className="text-sm font-medium">{t("managerOnly")}</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {approve?.offer ? (
            <Button
              size="sm"
              disabled={busy}
              aria-label={t("approveOfferAria", { name: driver.name })}
              onClick={() => onChoose(driver, "app", approve.cash)}
            >
              {t("approveOffer")}
            </Button>
          ) : null}
          {actions.offer ? (
            <Button
              size="sm"
              disabled={busy}
              aria-label={t("offerAria", { name: driver.name })}
              onClick={() => onChoose(driver, "app")}
            >
              {t("offer")}
            </Button>
          ) : null}
          {actions.call || approve?.call ? (
            <Button
              as="a"
              size="sm"
              href={`tel:${driver.phone}`}
              aria-label={t("callAria", { name: driver.name })}
            >
              {t("call")}
            </Button>
          ) : null}
          {actions.phone ? (
            <Button
              size="sm"
              variant="secondary"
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
              variant="secondary"
              disabled={busy}
              aria-label={t("approvePhoneAria", { name: driver.name })}
              onClick={() => onChoose(driver, "phone", approve.cash)}
            >
              {t("approvePhone")}
            </Button>
          ) : null}
        </div>
      </Card>
    </li>
  );
}

/** The reasons of a driver, as badges. Also used by the choices of automatic dispatch (BO-15), which add two reasons of their own. */
export function ReasonBadges({
  reasons,
  children,
}: {
  reasons: (DriverReason | AutoReason)[];
  /** Badges shown first. */
  children?: React.ReactNode;
}) {
  const t = useTranslations("backoffice.dispatch.reasons");
  return (
    <ul className="flex flex-wrap gap-2">
      {children}
      {reasons.map((r) => (
        <li key={r}>
          <Badge tone={reasonTone(r)} className="whitespace-normal!">
            {t(r)}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/** BO-15: how far the driver is from the pickup: from its pin, or roughly from the délégation. Nothing without a distance. */
export function DistanceLine({ driver }: { driver: Parameters<typeof distanceOf>[0] }) {
  const t = useTranslations("backoffice.dispatch.drivers");
  const locale = useLocale() as Locale;
  const distance = distanceOf(driver);
  if (!distance) return null;
  return (
    <p>
      {t.rich(distance.precision === "pin" ? "distancePin" : "distanceZone", {
        n: (chunks) => <Ltr>{chunks}</Ltr>,
        km: formatKm(distance.meters, locale),
      })}
    </p>
  );
}
