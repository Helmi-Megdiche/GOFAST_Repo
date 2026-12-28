"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  KpiTile,
  Ltr,
  PageHeader,
  Table,
  Tabs,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { isBackofficeRole, maskPhone, rightOf, type BackofficeRole } from "@fastgo/domain";
import { Link, useRouter } from "@/i18n/navigation";
import { PAPER_KINDS, fetchDrivers, paperStatus, type DriverItem } from "@/lib/drivers";
import { formatNumber } from "@/lib/indicators";
import { DateTime, Name } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { CreateDriver } from "./create-dialog";
import { PaperBadge } from "./paper-badge";

/**
 * A12 (BO-11, DR19): the drivers, by name, read by Direction, Opérations, Logistique and Admin. The papers (licence, insurance, inspection) come
 * as the API states them (`papers`, `renewals`), with the number of papers to renew over all drivers (`renewals_total`), and the zones as a
 * count (the names are on the profile). ZB3: the closed accesses are a second list, in the address (`?acces=fermes`). The header links to the applications (A14). The rest of the mockup (missions of the day, success,
 * rating, cash) is not drawn.
 */
export function DriversScreen() {
  const t = useTranslations("backoffice.drivers.list");
  const nav = useTranslations("backoffice.nav.items");
  const applications = useTranslations("backoffice.drivers.applications");
  const router = useRouter();
  const closed = useSearchParams().get("acces") === "fermes";
  const [pages, setPages] = useState<{ closed: boolean; cursors: string[] }>({
    closed,
    cursors: [],
  });
  // The other list starts at its first page.
  if (pages.closed !== closed) setPages({ closed, cursors: [] });
  const cursors = pages.closed === closed ? pages.cursors : [];
  const setCursors = (next: string[]) => setPages({ closed, cursors: next });
  const cursor = cursors.at(-1) ?? null;
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  // DR19 "G": only Logistique and Admin create a driver. The API checks again.
  const canCreate =
    role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, "DR19") === "G";
  const { answer, reload } = useRead(
    (client) => fetchDrivers(client, cursor, closed),
    `drivers:${closed}:${cursors.join(",")}`,
  );
  // A refused page (stale cursor) retries from the first page; any other failure retries as it is.
  const retry = () => (answer?.status === "rejected" && cursor ? setCursors([]) : reload());

  const choose = (value: string) =>
    router.replace(
      { pathname: "/livreurs", ...(value === "closed" ? { query: { acces: "fermes" } } : {}) },
      { scroll: false },
    );

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const list =
    answer === null ? (
      <Loading>{t("loading")}</Loading>
    ) : answer.status !== "ok" ? (
      <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
    ) : (
      <div className="flex flex-col gap-6">
        {closed ? null : (
          <>
            <RenewalsTile total={answer.renewalsTotal} />
            <Alert tone="info">{t("notice")}</Alert>
          </>
        )}
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t(closed ? "emptyClosed" : "empty")}</p>
          ) : (
            <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
              <THead>
                <Tr>
                  <Th>{t("columns.name")}</Th>
                  <Th>{t("columns.phone")}</Th>
                  <Th>{t("columns.state")}</Th>
                  <Th>{t("columns.vehicle")}</Th>
                  <Th>{t("columns.zones")}</Th>
                  {PAPER_KINDS.map((paper) => (
                    <Th key={paper}>{t(`columns.${paper}`)}</Th>
                  ))}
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
      </div>
    );
  return (
    <>
      <PageHeader
        title={nav("livreurs")}
        actions={
          <>
            <Button as={Link} variant="secondary" href="/livreurs/candidatures">
              {applications("link")}
            </Button>
            {canCreate ? <CreateDriver onStale={reload} /> : null}
          </>
        }
      />
      <Tabs
        label={t("filterLabel")}
        value={closed ? "closed" : "active"}
        onChange={choose}
        className="min-w-0"
        items={(["active", "closed"] as const).map((value) => ({
          value,
          label: t(`filters.${value}`),
          content: (value === "closed") === closed ? list : null,
        }))}
      />
    </>
  );
}

/** Papers ended or ending within 30 days, over all the drivers (BO-11, "documents à échéance"). */
function RenewalsTile({ total }: { total: number }) {
  const t = useTranslations("backoffice.drivers.renewals");
  const locale = useLocale() as Locale;
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <div data-testid="renewals-tile" className="grid">
        <KpiTile
          label={t("label")}
          value={<Ltr>{formatNumber(total, locale)}</Ltr>}
          detail={t("detail")}
          tone={total > 0 ? "alert" : "default"}
        />
      </div>
    </div>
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
          className="font-medium whitespace-nowrap text-orange-dark underline"
        >
          <Name>{driver.name}</Name>
        </Link>
      </Td>
      <Td label={t("columns.phone")}>
        <Ltr className="whitespace-nowrap">{maskPhone(driver.phone) || driver.phone}</Ltr>
      </Td>
      <Td label={t("columns.state")}>
        <span className="flex flex-col items-start gap-1">
          {driver.access_closed_at === null ? (
            <Badge tone={driver.on_duty ? "success" : "neutral"}>
              {driver.on_duty ? t("onDuty") : t("offDuty")}
            </Badge>
          ) : (
            <Badge tone="neutral">{t("accessClosed")}</Badge>
          )}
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
      {PAPER_KINDS.map((paper) => (
        <Td key={paper} label={t(`columns.${paper}`)}>
          <PaperBadge paper={paper} status={paperStatus(driver, paper)} />
        </Td>
      ))}
    </Tr>
  );
}
