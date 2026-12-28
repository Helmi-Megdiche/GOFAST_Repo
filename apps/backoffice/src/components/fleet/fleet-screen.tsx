"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Button, Icon, PageHeader, Tabs } from "@fastgo/ui";
import type { BackofficeRole } from "@fastgo/domain";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import {
  addsReceipts,
  fleetTabs,
  parseTab,
  readsFleet,
  writesFleet,
  type FleetTab,
} from "@/lib/fleet-view";
import { fetchVehicles } from "@/lib/vehicles";
import { ltrNumber } from "../format";
import { useRole } from "../merchants/shared";
import { ForbiddenPage } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { CreateVehicle } from "./create-dialog";
import { EquipmentTab } from "./equipment-tab";
import { ExpensesTab } from "./expenses-tab";
import { MaintenanceTab } from "./maintenance-tab";
import { VehiclesTab, type VehicleView } from "./vehicles-tab";

/**
 * A27 (GES-03, GES-07, DR19, DR31): "Flotte et matériel", with the tab in the address (`?vue=`). Management and operations read; Logistique
 * and Admin also write; the accountant has the expenses only, and asks nothing about the vehicles.
 */
export function FleetScreen() {
  const role = useRole();
  return role && fleetTabs(role).length ? <Fleet role={role} /> : <ForbiddenPage />;
}

const ADD = {
  entretiens: "maintenance.add",
  materiel: "equipment.add",
  depenses: "expenses.add",
} as const;

function Fleet({ role }: { role: BackofficeRole }) {
  const t = useTranslations("backoffice.fleet");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const tab = parseTab(new URLSearchParams(params.toString()), role);
  const fleet = readsFleet(role);
  const writes = writesFleet(role);
  const [view, setView] = useState<VehicleView>("inService");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1) ?? null;
  const vehicles = useRead(
    async (client) =>
      fleet ? fetchVehicles(client, view === "inService", cursor) : { status: "skipped" as const },
    `${view} ${cursors.join(",")}`,
  );
  // The tab whose form is open: another tab, also by Back, closes it.
  const [addingIn, setAddingIn] = useState<FleetTab | null>(null);
  if (addingIn && addingIn !== tab) setAddingIn(null);
  const adding = addingIn === tab;
  /** After a lost answer, no new form until the list of the tab is read. */
  const [held, setHeld] = useState(false);
  const read = vehicles.answer?.status === "skipped" ? null : vehicles.answer;
  // A refused page (stale cursor) retries from the first page; any other failure retries as it is.
  const retry = () => (read?.status === "rejected" && cursor ? setCursors([]) : vehicles.reload());

  if (read?.status === "forbidden") return <ForbiddenPage />;

  const go = (next: string) => {
    setAddingIn(null);
    router.push(next === "vehicules" ? pathname : `${pathname}?vue=${next}`, { scroll: false });
  };
  const add = () => setAddingIn(tab);
  const closeAdd = () => setAddingIn(null);
  const panel = (name: FleetTab) =>
    tab !== name ? null : (
      <div className="pt-4">
        {name === "vehicules" ? (
          <VehiclesTab
            answer={read}
            view={view}
            onView={(v) => {
              setView(v);
              setCursors([]);
            }}
            page={cursors.length + 1}
            onPrevious={() => setCursors(cursors.slice(0, -1))}
            onNext={(next) => setCursors([...cursors, next])}
            onRetry={retry}
          />
        ) : name === "entretiens" ? (
          <MaintenanceTab
            writes={writes}
            adding={adding}
            onCloseAdd={closeAdd}
            onHeld={setHeld}
            onChanged={vehicles.refresh}
          />
        ) : name === "materiel" ? (
          <EquipmentTab writes={writes} adding={adding} onCloseAdd={closeAdd} onHeld={setHeld} />
        ) : (
          <ExpensesTab
            role={role}
            writes={writes}
            attaches={addsReceipts(role)}
            adding={adding}
            onCloseAdd={closeAdd}
            onHeld={setHeld}
            onChanged={vehicles.refresh}
          />
        )}
      </div>
    );

  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          !writes ? null : tab === "vehicules" ? (
            <CreateVehicle onStale={vehicles.reload} />
          ) : (
            <Button onClick={held ? undefined : add} aria-disabled={held || undefined}>
              <Icon name="plus" size="sm" />
              {t(ADD[tab])}
            </Button>
          )
        }
      />
      {read?.status === "ok" && read.renewalsTotal > 0 ? (
        <Alert tone="warning">
          <span>
            {t.rich("banner", {
              count: read.renewalsTotal,
              n: ltrNumber,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </span>
        </Alert>
      ) : null}
      {read?.status === "ok" && read.maintenanceTotal > 0 ? (
        <Alert tone="warning">
          <span>
            {t.rich("maintenanceBanner", {
              count: read.maintenanceTotal,
              n: ltrNumber,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}{" "}
            {tab === "entretiens" ? null : (
              <Link href={`${pathname}?vue=entretiens`} className="font-semibold underline">
                {t("maintenanceBannerLink")}
              </Link>
            )}
          </span>
        </Alert>
      ) : null}
      <Tabs
        label={t("tabsLabel")}
        value={tab}
        onChange={go}
        items={fleetTabs(role).map((name) => ({
          value: name,
          label: t(`tabs.${name}`),
          content: panel(name),
        }))}
        className="min-w-0"
      />
    </>
  );
}
