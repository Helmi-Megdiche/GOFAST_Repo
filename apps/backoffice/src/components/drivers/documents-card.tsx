"use client";

import { useTranslations } from "next-intl";
import { Alert, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { PAPER_KINDS, paperStatus, type DriverItem, type DriverProfile } from "@/lib/drivers";
import { DateOnly } from "../format";
import { VehicleName } from "../fleet/vehicle-name";
import { PaperBadge } from "./paper-badge";

/**
 * A13 "Documents" (BO-11): each paper with the date the staff typed and its state as the API says it. Only the dates are kept, never a copy
 * of the paper. The licence is the driver's; the insurance and the inspection are the papers of their vehicle (GES-03), linked here. `wide`: alone on its row (no cash card), the three papers sit side by side.
 */
export function DocumentsCard({
  item,
  profile,
  wide,
}: {
  item: DriverItem;
  profile: DriverProfile;
  wide: boolean;
}) {
  const t = useTranslations("backoffice.drivers.detail");
  return (
    <Card as="section" aria-labelledby="documents-title" className="flex flex-col gap-3">
      <h2 id="documents-title" className="text-h4">
        {t("documentsTitle")}
      </h2>
      {item.vehicle ? (
        <p className="text-sm">
          <span className="block text-2xs text-muted">{t("vehiclePapers")}</span>
          <Link
            href={`/flotte/${item.vehicle.id}`}
            className="font-semibold text-orange-dark underline"
          >
            <VehicleName vehicle={item.vehicle} />
          </Link>
        </p>
      ) : item.access_closed_at === null ? (
        <Alert tone="warning">
          {t("noVehicle")}{" "}
          <Link href="/flotte" className="font-semibold underline">
            {t("fleetLink")}
          </Link>
        </Alert>
      ) : null}
      <ul
        className={
          wide
            ? "grid gap-x-8 gap-y-3 md:grid-cols-3"
            : "flex flex-1 flex-col divide-y divide-row-line"
        }
      >
        {PAPER_KINDS.map((paper) => {
          const until = paper === "licence" ? profile.licence_until : item[`${paper}_until`];
          return (
            <li
              key={paper}
              data-paper={paper}
              className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-1 ${
                wide ? "" : "flex-1 py-3 first:pt-0 last:pb-0"
              }`}
            >
              <span className="flex flex-col">
                <span className="text-sm font-medium">{t(paper)}</span>
                <span className="text-2xs text-muted">
                  {until
                    ? t.rich("until", { date: () => <DateOnly value={until} /> })
                    : t("noDate")}
                </span>
              </span>
              <span className="ms-auto">
                <PaperBadge paper={paper} status={paperStatus(item, paper)} />
              </span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
