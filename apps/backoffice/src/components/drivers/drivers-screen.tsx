"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { isBackofficeRole, maskPhone, rightOf, type BackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { fetchDrivers, type DriverItem } from "@/lib/drivers";
import { DateTime } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { CreateDriver } from "./create-dialog";
import { PaperBadge } from "./paper-badge";

/**
 * A12 (BO-11, DR19): the drivers, by name, read by Direction, Opérations, Logistique and Admin. The papers come as the API states them
 * (ok, expired, missing: R302), the zones as a count (the names are on the profile). What the API does not return (courses, success rate,
 * rating, cash) is not drawn.
 */
export function DriversScreen() {
  const t = useTranslations("backoffice.drivers.list");
  const nav = useTranslations("backoffice.nav.items");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1) ?? null;
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  // DR19 "G": only Logistique and Admin create a driver. The API checks again.
  const canCreate =
    role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, "DR19") === "G";
  const { answer, reload } = useRead((client) => fetchDrivers(client, cursor), cursors.join(","));
  // A refused page (stale cursor) retries from the first page; any other failure retries as it is.
  const retry = () => (answer?.status === "rejected" && cursor ? setCursors([]) : reload());

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={nav("livreurs")}
        actions={canCreate ? <CreateDriver onStale={reload} /> : undefined}
      />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
      ) : (
        <>
          <Alert tone="info">{t("notice")}</Alert>
          <Card flush className="flex flex-col">
            {answer.items.length === 0 ? (
              <p className="p-5 text-muted">{t("empty")}</p>
            ) : (
              <Table label={t("caption")} caption={t("caption")} stacked>
                <THead>
                  <Tr>
                    <Th>{t("columns.name")}</Th>
                    <Th>{t("columns.phone")}</Th>
                    <Th>{t("columns.state")}</Th>
                    <Th>{t("columns.vehicle")}</Th>
                    <Th>{t("columns.zones")}</Th>
                    <Th>{t("columns.insurance")}</Th>
                    <Th>{t("columns.inspection")}</Th>
                  </Tr>
                </THead>
                <TBody>
                  {answer.items.map((driver) => (
                    <DriverRow key={driver.driver_id} driver={driver} />
                  ))}
                </TBody>
              </Table>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
              <p className="text-sm text-muted">
                {t("summary", { count: answer.items.length, page: cursors.length + 1 })}
              </p>
              <nav aria-label={t("pagination")} className="flex gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={cursors.length === 0}
                  onClick={() => setCursors(cursors.slice(0, -1))}
                >
                  {t("previous")}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={answer.nextCursor === null}
                  onClick={() => answer.nextCursor && setCursors([...cursors, answer.nextCursor])}
                >
                  {t("next")}
                </Button>
              </nav>
            </div>
          </Card>
        </>
      )}
    </>
  );
}

function DriverRow({ driver }: { driver: DriverItem }) {
  const t = useTranslations("backoffice.drivers.list");
  const vehicles = useTranslations("backoffice.drivers.vehicles");
  const platforms = useTranslations("backoffice.drivers.platform");
  return (
    <Tr>
      <Td label={t("columns.name")}>
        <Link
          href={`/livreurs/${driver.driver_id}`}
          className="font-medium text-orange-dark underline"
        >
          {driver.name}
        </Link>
      </Td>
      <Td label={t("columns.phone")}>
        <Ltr>{maskPhone(driver.phone) || driver.phone}</Ltr>
      </Td>
      <Td label={t("columns.state")}>
        <span className="flex flex-col items-start gap-1">
          <Badge tone={driver.on_duty ? "success" : "neutral"}>
            {driver.on_duty ? t("onDuty") : t("offDuty")}
          </Badge>
          <span className="text-2xs text-muted">
            {driver.last_seen_at
              ? t.rich("lastSeen", { date: () => <DateTime value={driver.last_seen_at!} /> })
              : t("neverSeen")}
          </span>
        </span>
      </Td>
      <Td label={t("columns.vehicle")}>
        <span className="flex flex-col gap-0.5">
          <span>{driver.vehicle_kind ? vehicles(driver.vehicle_kind) : t("notSet")}</span>
          {driver.device_platform ? (
            <span className="text-2xs text-muted">{platforms(driver.device_platform)}</span>
          ) : null}
        </span>
      </Td>
      <Td label={t("columns.zones")}>{t("zonesCount", { count: driver.zones.length })}</Td>
      <Td label={t("columns.insurance")}>
        <PaperBadge state={driver.papers.insurance} />
      </Td>
      <Td label={t("columns.inspection")}>
        <PaperBadge state={driver.papers.inspection} />
      </Td>
    </Tr>
  );
}
