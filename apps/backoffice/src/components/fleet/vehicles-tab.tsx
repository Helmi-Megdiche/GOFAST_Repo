"use client";

import { useTranslations } from "next-intl";
import { Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  VEHICLE_PAPERS,
  isRed,
  paperLevel,
  type Vehicle,
  type VehiclesAnswer,
} from "@/lib/vehicles";
import { DateOnly, Name } from "../format";
import { LINK, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { VehiclePaperBadge } from "./paper-badge";
import { Km, MaintenanceBadge } from "./parts";

export const VEHICLE_VIEWS = ["inService", "retired"] as const;
export type VehicleView = (typeof VEHICLE_VIEWS)[number];

/** A27, tab Véhicules (GES-03, GES-07): the vehicles, the one that needs somebody first (the API's order). */
export function VehiclesTab({
  answer,
  view,
  onView,
  page,
  onPrevious,
  onNext,
  onRetry,
}: {
  answer: VehiclesAnswer | null;
  view: VehicleView;
  onView: (view: VehicleView) => void;
  page: number;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
  onRetry: () => void;
}) {
  const t = useTranslations("backoffice.fleet");
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ViewChips
        label={t("views.label")}
        views={VEHICLE_VIEWS}
        current={view}
        text={(v) => t(`views.${v}`)}
        onPick={onView}
      />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={onRetry} />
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
                  <Th alignEnd>{t("columns.mileage")}</Th>
                  {VEHICLE_PAPERS.map((paper) => (
                    <Th key={paper}>{t(`columns.${paper}`)}</Th>
                  ))}
                  <Th>{t("columns.nextMaintenance")}</Th>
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
              {t("summary", { count: answer.items.length, page })}
            </p>
            <nav aria-label={t("pagination")} className="flex gap-2">
              <Button size="sm" variant="secondary" disabled={page === 1} onClick={onPrevious}>
                {t("previous")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={answer.nextCursor === null}
                onClick={() => answer.nextCursor && onNext(answer.nextCursor)}
              >
                {t("next")}
              </Button>
            </nav>
          </div>
        </Card>
      )}
    </div>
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
      <Td label={t("columns.mileage")} alignEnd>
        {vehicle.mileage_km === null ? (
          <span className="text-muted">{t("noValue")}</span>
        ) : (
          <Km value={vehicle.mileage_km} />
        )}
      </Td>
      {VEHICLE_PAPERS.map((paper) => (
        <Td key={paper} label={t(`columns.${paper}`)}>
          <VehiclePaperBadge paper={paper} level={paperLevel(vehicle, paper)} />
        </Td>
      ))}
      <Td label={t("columns.nextMaintenance")}>
        <NextMaintenance next={vehicle.next_maintenance} />
      </Td>
    </Tr>
  );
}

/** The work, then when: a badge says late or soon, never the colour alone. */
function NextMaintenance({ next }: { next: Vehicle["next_maintenance"] }) {
  const t = useTranslations("backoffice.fleet");
  if (!next) return <span className="text-muted">{t("noNext")}</span>;
  return (
    <span className="inline-flex min-w-0 flex-col items-start gap-1 group-data-stacked/table:@max-[600px]:items-end">
      <bdi className="break-words">{next.work}</bdi>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted group-data-stacked/table:@max-[600px]:justify-end">
        {next.state === "planned" ? null : <MaintenanceBadge state={next.state} />}
        {next.due_km === null ? null : <Km value={next.due_km} />}
        {next.due_on === null ? null : (
          <span className="whitespace-nowrap">
            <DateOnly value={next.due_on} style="mediumDate" />
          </span>
        )}
      </span>
    </span>
  );
}
