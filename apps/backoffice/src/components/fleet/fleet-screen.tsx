"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Ltr, PageHeader, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { isBackofficeRole, rightOf, type BackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { VEHICLE_PAPERS, fetchVehicles, isRed, paperLevel, type Vehicle } from "@/lib/vehicles";
import { Name, ltrNumber } from "../format";
import { LINK, ViewChips } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { CreateVehicle } from "./create-dialog";
import { VehiclePaperBadge } from "./paper-badge";

const VIEWS = ["inService", "retired"] as const;
type View = (typeof VIEWS)[number];

/**
 * A27 (GES-03, R302, DR19): the vehicles, the one that needs somebody first (the API's order), with the number of papers to renew over all
 * the vehicles in service. The mockup's mileage, next service and the other tabs (maintenance, equipment, expenses) are a later slice (XB6).
 */
export function FleetScreen() {
  const t = useTranslations("backoffice.fleet");
  const [view, setView] = useState<View>("inService");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1) ?? null;
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  // DR19 "G": only Logistique and Admin add a vehicle. The API checks again.
  const canCreate =
    role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, "DR19") === "G";
  const { answer, reload } = useRead(
    (client) => fetchVehicles(client, view === "inService", cursor),
    `${view} ${cursors.join(",")}`,
  );
  // A refused page (stale cursor) retries from the first page; any other failure retries as it is.
  const retry = () => (answer?.status === "rejected" && cursor ? setCursors([]) : reload());

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={canCreate ? <CreateVehicle onStale={reload} /> : null}
      />
      {answer?.status === "ok" && answer.renewalsTotal > 0 ? (
        <Alert tone="warning">
          <span>
            {t.rich("banner", {
              count: answer.renewalsTotal,
              n: ltrNumber,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </span>
        </Alert>
      ) : null}
      <ViewChips
        label={t("views.label")}
        views={VIEWS}
        current={view}
        text={(v) => t(`views.${v}`)}
        onPick={(v) => {
          setView(v);
          setCursors([]);
        }}
      />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t(view === "inService" ? "empty" : "emptyRetired")}</p>
          ) : (
            <Table label={t("caption")} caption={t("caption")} stacked>
              <THead>
                <Tr>
                  <Th>{t("columns.vehicle")}</Th>
                  <Th>{t("columns.plate")}</Th>
                  <Th>{t("columns.driver")}</Th>
                  {VEHICLE_PAPERS.map((paper) => (
                    <Th key={paper}>{t(`columns.${paper}`)}</Th>
                  ))}
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((vehicle) => (
                  <VehicleRow key={vehicle.id} vehicle={vehicle} />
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
      )}
    </>
  );
}

function VehicleRow({ vehicle }: { vehicle: Vehicle }) {
  const t = useTranslations("backoffice.fleet");
  const kinds = useTranslations("backoffice.drivers.vehicles");
  return (
    // A retired vehicle blocks nobody: no tint.
    <Tr tone={vehicle.in_service && isRed(vehicle) ? "error" : "default"}>
      <Td label={t("columns.vehicle")}>
        <Link href={`/flotte/${vehicle.id}`} className={LINK}>
          <Name>{vehicle.name ?? (vehicle.kind ? kinds(vehicle.kind) : t("unnamed"))}</Name>
        </Link>
      </Td>
      <Td label={t("columns.plate")}>
        {vehicle.plate ? (
          <Ltr mono className="whitespace-nowrap">
            {vehicle.plate}
          </Ltr>
        ) : (
          t("plateMissing")
        )}
      </Td>
      <Td label={t("columns.driver")}>
        {vehicle.driver ? (
          <Link href={`/livreurs/${vehicle.driver.id}`} className={LINK}>
            <Name>{vehicle.driver.name}</Name>
          </Link>
        ) : (
          t("noDriver")
        )}
      </Td>
      {VEHICLE_PAPERS.map((paper) => (
        <Td key={paper} label={t(`columns.${paper}`)}>
          <VehiclePaperBadge paper={paper} level={paperLevel(vehicle, paper)} />
        </Td>
      ))}
    </Tr>
  );
}
