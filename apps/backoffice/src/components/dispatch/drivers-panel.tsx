"use client";

import { useTranslations } from "next-intl";
import { Badge, Button, Card, Ltr } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import {
  actionsOf,
  fetchDrivers,
  isInformation,
  type DispatchDriver,
  type DriverReason,
  type Via,
} from "@/lib/dispatch";
import { DateTime } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** The drivers of one order (BO-06): eligible first as the API ranks them, each with the reasons, the vehicle and the last signs of life. */
export function DriversPanel({
  orderId,
  busy,
  onChoose,
}: {
  orderId: string;
  /** A request is running: no new choice. */
  busy: boolean;
  onChoose: (driver: DispatchDriver, via: Via) => void;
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
        <DriverCard key={driver.driver_id} driver={driver} busy={busy} onChoose={onChoose} />
      ))}
    </ul>
  );
}

function DriverCard({
  driver,
  busy,
  onChoose,
}: {
  driver: DispatchDriver;
  busy: boolean;
  onChoose: (driver: DispatchDriver, via: Via) => void;
}) {
  const t = useTranslations("backoffice.dispatch.drivers");
  const reasons = useTranslations("backoffice.dispatch.reasons");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const actions = actionsOf(driver);
  const phone = formatPhone(driver.phone) || driver.phone;
  const reasonTone = (r: DriverReason) =>
    r === "onDuty" || r === "free" ? "success" : isInformation(r) ? "neutral" : "danger";
  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-h4">{driver.name}</p>
          <Badge tone={driver.eligible ? "success" : "neutral"}>
            {driver.eligible ? t("eligible") : t("notEligible")}
          </Badge>
        </div>
        <ul className="flex flex-wrap gap-2">
          {driver.reasons.map((r) => (
            <li key={r}>
              <Badge tone={reasonTone(r)}>{reasons(r)}</Badge>
            </li>
          ))}
        </ul>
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
          <p>
            <Ltr>{phone}</Ltr>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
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
          {actions.call ? (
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
        </div>
      </Card>
    </li>
  );
}
