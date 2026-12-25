"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Icon, PageHeader, Tabs } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canReadContracts } from "@/lib/merchants";
import { canPrepareGrid } from "@/lib/price-grids";
import { ForbiddenPage } from "../orders/read-states";
import { GridsTab } from "../pricing/grids-tab";
import { PromoCodesTab } from "../pricing/promo-codes-tab";
import { QuotesTab } from "../quotes/quotes-tab";
import { SurchargesTab } from "../pricing/surcharges-tab";
import { ContractsTab } from "./contracts-tab";
import { useRole } from "./shared";

const TABS = ["grilles", "contrats", "devis", "majorations", "promos"] as const;

/** A25 "Contrats et tarifs" (DR14 to DR17): grids, contracts, merchant quotes (GES-10), surcharges and promo codes. The simulator (L2) is not built. */
export function ContractsScreen() {
  const role = useRole();
  const [forbidden, setForbidden] = useState(false);
  return role && canReadContracts(role) && !forbidden ? (
    <Pricing role={role} onForbidden={() => setForbidden(true)} />
  ) : (
    <ForbiddenPage />
  );
}

function Pricing({
  role,
  onForbidden,
}: {
  role: NonNullable<ReturnType<typeof useRole>>;
  onForbidden: () => void;
}) {
  const [contractsVersion, setContractsVersion] = useState(0);
  const t = useTranslations("backoffice.contracts");
  const p = useTranslations("backoffice.pricing");
  const params = useSearchParams();
  const asked = params.get("onglet");
  // An address from before the tabs (`?vue=`) is one of the contracts.
  const first = TABS.find((tab) => tab === asked) ?? (params.has("vue") ? "contrats" : "grilles");
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          canPrepareGrid(role) ? (
            <Button as={Link} href="/contrats/grilles/nouvelle">
              <Icon name="plus" size="sm" />
              {p("newGrid")}
            </Button>
          ) : undefined
        }
      />
      <Tabs
        label={p("tabsLabel")}
        defaultValue={first}
        className="min-w-0"
        items={[
          {
            value: "grilles",
            label: p("tabs.grids"),
            content: <GridsTab contractsVersion={contractsVersion} onForbidden={onForbidden} />,
          },
          {
            value: "contrats",
            label: p("tabs.contracts"),
            content: (
              <ContractsTab
                onForbidden={onForbidden}
                onChanged={() => setContractsVersion((n) => n + 1)}
              />
            ),
          },
          {
            value: "devis",
            label: p("tabs.quotes"),
            content: <QuotesTab onForbidden={onForbidden} />,
          },
          {
            value: "majorations",
            label: p("tabs.surcharges"),
            content: <SurchargesTab onForbidden={onForbidden} />,
          },
          {
            value: "promos",
            label: p("tabs.promos"),
            content: <PromoCodesTab onForbidden={onForbidden} />,
          },
        ]}
      />
    </>
  );
}
