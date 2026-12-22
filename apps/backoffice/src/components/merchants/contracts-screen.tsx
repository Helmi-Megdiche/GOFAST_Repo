"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Card, PageHeader } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  CONTRACT_VIEWS,
  canApproveContract,
  canPrepareContract,
  canReadContracts,
  contractFiltersToSearch,
  contractQuery,
  fetchContracts,
  parseContractFilters,
  type Contract,
} from "@/lib/merchants";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { ApproveDialog, ContractTable, NewContract } from "./contracts";
import { ViewChips, useRole } from "./shared";

/**
 * A25 (R104, DR14 to DR16): the merchant contracts, newest first, with the status chip in the address. Price grids, fees, promo codes (GES-01,
 * CMD-07) and the simulator (L2) are not built, so there is no tab for them.
 */
export function ContractsScreen() {
  const role = useRole();
  return role && canReadContracts(role) ? <Contracts /> : <ForbiddenPage />;
}

function Contracts() {
  const t = useTranslations("backoffice.contracts");
  const role = useRole();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = parseContractFilters(new URLSearchParams(params.toString()));
  const query = contractQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchContracts(client, query),
    contractFiltersToSearch(filters),
  );
  const [approving, setApproving] = useState<Contract | null>(null);
  const [notice, setNotice] = useState<"created" | "approved" | null>(null);
  if (!role) return null;
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          canPrepareContract(role) ? (
            <NewContract
              onDone={() => {
                setNotice("created");
                reload();
              }}
            />
          ) : undefined
        }
      />
      {notice ? (
        <Alert tone="success">{t(notice === "created" ? "create.done" : "approve.done")}</Alert>
      ) : null}
      <Card as="section" flush aria-labelledby="contracts-title" className="flex min-w-0 flex-col">
        <div className="flex flex-col gap-3 px-5 pt-5 pb-3">
          <h2 id="contracts-title" className="text-h4">
            {t("section")}
          </h2>
          <ViewChips
            label={t("viewsLabel")}
            views={CONTRACT_VIEWS}
            current={filters.view}
            text={(view) => t(`views.${view}`)}
            onPick={(view) => {
              const q = contractFiltersToSearch({ view });
              router.push(q ? `${pathname}?${q}` : pathname);
            }}
          />
        </div>
        {answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
          </div>
        ) : (
          <ContractTable
            answer={answer}
            query={query}
            showCompany
            onApprove={canApproveContract(role) ? setApproving : undefined}
          />
        )}
      </Card>
      <ApproveDialog
        contract={approving}
        onClose={(approved, stale) => {
          setApproving(null);
          if (approved) setNotice("approved");
          if (approved || stale) reload();
        }}
      />
    </>
  );
}
