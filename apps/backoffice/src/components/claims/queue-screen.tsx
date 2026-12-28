"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Card, Field, PageHeader, Select } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  FILTER_CATEGORIES,
  PRIORITIES,
  QUEUE_VIEWS,
  canActOnClaims,
  canManageTemplates,
  canReadClaims,
  claimFiltersToSearch,
  fetchQueue,
  parseClaimFilters,
  queueQuery,
  type ClaimFilters,
  type QueueAnswer,
  type QueueCounts,
} from "@/lib/claims";
import { ViewChips, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { NewTicket } from "./new-ticket";
import { QueueTable } from "./queue-table";
import { useCategoryLabel } from "./shared";
import { useAddressFilters } from "../use-address-filters";

/** A15 (BO-12, DR21, R804): the claims, by priority then answer due. The tab and the filters are in the address. */
export function QueueScreen() {
  const role = useRole();
  return role && canReadClaims(role) ? <Queue /> : <ForbiddenPage />;
}

function Queue() {
  const t = useTranslations("backoffice.claims");
  const category = useCategoryLabel();
  const role = useRole();
  const params = useSearchParams();
  const [filters, move] = useAddressFilters(
    parseClaimFilters(new URLSearchParams(params.toString())),
    claimFiltersToSearch,
  );
  const query = queueQuery(filters);
  const key = `claims ${claimFiltersToSearch(filters)}`;
  // How many pages of this view are on screen: a quiet read (a live event) reads as many again, so "load more" is not undone.
  const pages = useRef({ key, shown: 1 });
  const { answer, reload } = useRead(
    async (client): Promise<QueueAnswer> => {
      if (pages.current.key !== key) pages.current = { key, shown: 1 };
      let all = await fetchQueue(client, query);
      for (let n = 1; n < pages.current.shown && all.status === "ok" && all.nextCursor; n++) {
        const next: QueueAnswer = await fetchQueue(client, query, all.nextCursor);
        if (next.status !== "ok") return next;
        all = { ...next, items: [...all.items, ...next.items] };
      }
      return all;
    },
    key,
    ["claim.changed"],
  );
  // The tabs keep their counts while another view is read.
  const [counts, setCounts] = useState<QueueCounts | null>(null);
  if (answer?.status === "ok" && answer.counts !== counts) setCounts(answer.counts);
  if (!role) return null;
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const go = (next: Partial<ClaimFilters>) => move({ ...filters, ...next });
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          <>
            {canManageTemplates(role) ? (
              <Button as={Link} href="/reclamations/modeles" variant="secondary">
                {t("templatesLink")}
              </Button>
            ) : null}
            {canActOnClaims(role) ? (
              <NewTicket
                onStale={() => {
                  // Without filters, or one could hide the new ticket.
                  move(parseClaimFilters(new URLSearchParams()));
                  reload();
                }}
              />
            ) : null}
          </>
        }
      />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <ViewChips
          label={t("viewsLabel")}
          views={QUEUE_VIEWS}
          current={filters.view}
          text={(view) =>
            view === "archived" || !counts
              ? t(`views.${view}`)
              : t("viewCount", { view: t(`views.${view}`), count: String(counts[view]) })
          }
          onPick={(view) => go({ view })}
        />
        <div className="flex flex-wrap gap-3">
          <Field label={t("filters.category")}>
            <Select
              value={filters.category ?? ""}
              onChange={(e) =>
                go({ category: FILTER_CATEGORIES.find((c) => c === e.target.value) ?? null })
              }
            >
              <option value="">{t("filters.all")}</option>
              {FILTER_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {category(c)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("filters.priority")}>
            <Select
              value={filters.priority ?? ""}
              onChange={(e) =>
                go({ priority: PRIORITIES.find((p) => p === e.target.value) ?? null })
              }
            >
              <option value="">{t("filters.allPriorities")}</option>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {t(`priority.${p}`)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </div>
      <Card flush className="flex min-w-0 flex-col">
        {answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
          </div>
        ) : (
          <QueueTable
            answer={answer}
            query={query}
            onPage={() => {
              pages.current.shown += 1;
            }}
          />
        )}
      </Card>
    </>
  );
}
