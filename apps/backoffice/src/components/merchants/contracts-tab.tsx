"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Card } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  CONTRACT_VIEWS,
  canApproveContract,
  canPrepareContract,
  contractFiltersToSearch,
  contractQuery,
  fetchContracts,
  parseContractFilters,
  type Contract,
} from "@/lib/merchants";
import { canAskChange } from "@/lib/settings";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useForbidden } from "../pricing/use-forbidden";
import { RequestDialog, type RequestTarget } from "../settings/request-dialog";
import { ApproveDialog, ContractTable, NewContract } from "./contracts";
import { useFocusBack, type FocusBack } from "../use-focus-back";
import { ViewChips, useRole } from "./shared";

/** A25 "Contrats clients" (R104, DR14 to DR16): the merchant contracts, newest first, with the status chip in the address. */
export function ContractsTab({
  onForbidden,
  onChanged,
}: {
  onForbidden: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.contracts");
  const request = useTranslations("backoffice.settings.request");
  const role = useRole();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = parseContractFilters(new URLSearchParams(params.toString()));
  const query = contractQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchContracts(client, query),
    `contracts:${contractFiltersToSearch(filters)}`,
  );
  const [approving, setApproving] = useState<Contract | null>(null);
  const [asking, setAsking] = useState<RequestTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useForbidden(answer, onForbidden);
  const focusBack = useFocusBack(answer?.status === "ok");
  if (!role) return null;
  return (
    <div className="flex flex-col gap-3">
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <Card as="section" flush aria-labelledby="contracts-title" className="flex min-w-0 flex-col">
        <div className="flex flex-col gap-3 px-5 pt-5 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="contracts-title" className="text-h4">
              {t("section")}
            </h2>
            {canPrepareContract(role) ? (
              <NewContract
                onDone={() => {
                  setNotice(t("create.done"));
                  reload();
                }}
                onStale={() => {
                  // The whole list: another view could hide the new draft.
                  if (contractFiltersToSearch(filters)) router.push(`${pathname}?onglet=contrats`);
                  reload();
                }}
              />
            ) : null}
          </div>
          <ViewChips
            label={t("viewsLabel")}
            views={CONTRACT_VIEWS}
            current={filters.view}
            text={(view) => t(`views.${view}`)}
            onPick={(view) => {
              const q = contractFiltersToSearch({ view });
              router.push(`${pathname}?onglet=contrats${q ? `&${q}` : ""}`, { scroll: false });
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
            onLimit={
              canAskChange(role)
                ? (contract) => {
                    setNotice(null);
                    setAsking({
                      setting: "credit_limit_millimes",
                      unit: "millimes",
                      value: contract.credit_limit_millimes,
                      nullable: false,
                      minimum: 0,
                      maximum: Number.MAX_SAFE_INTEGER,
                      contract: { id: contract.id, company: contract.company_name },
                    });
                  }
                : undefined
            }
          />
        )}
      </Card>
      <ApproveDialog
        contract={approving}
        onClose={(approved, stale) => {
          if ((approved || stale) && approving) focusBack(rowButton(`approve:${approving.id}`));
          setApproving(null);
          if (approved) setNotice(t("approve.done"));
          if (approved || stale) {
            reload();
            onChanged();
          }
        }}
      />
      <RequestDialog
        target={asking}
        onClose={(sent, stale) => {
          if ((sent || stale) && asking?.contract)
            focusBack(rowButton(`limit:${asking.contract.id}`));
          setAsking(null);
          if (sent) setNotice(request("done"));
          if (sent || stale) reload();
        }}
      />
    </div>
  );
}

/** A button of a line of the list, and the card of that list. */
const rowButton = (key: string): FocusBack => ({
  opener: `[data-focus="${key}"]`,
  card: '[aria-labelledby="contracts-title"]',
});
