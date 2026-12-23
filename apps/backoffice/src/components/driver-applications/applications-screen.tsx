"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Badge,
  Button,
  Card,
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
import { maskPhone } from "@fastgo/domain";
import { Link, useRouter } from "@/i18n/navigation";
import {
  TABS,
  etatOf,
  fetchApplications,
  tabOf,
  type ApplicationItem,
  type Tab,
} from "@/lib/driver-applications";
import { DateTime, Name } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { StatusBadge } from "./status-badge";

/**
 * A14 (BO-11, DR19): the driver applications, newest first, filtered by state. The tab is in the address (`?etat=`), so Back from an
 * application returns to it. Only the selected tab is read.
 */
export function ApplicationsScreen() {
  const t = useTranslations("backoffice.drivers.applications.list");
  const router = useRouter();
  const tab = tabOf(useSearchParams().get("etat"));
  const [pages, setPages] = useState<{ tab: Tab; cursors: string[] }>({ tab, cursors: [] });
  // Another tab starts at its first page.
  if (pages.tab !== tab) setPages({ tab, cursors: [] });
  const cursors = pages.tab === tab ? pages.cursors : [];
  const setCursors = (next: string[]) => setPages({ tab, cursors: next });
  const cursor = cursors.at(-1) ?? null;
  const { answer, reload } = useRead(
    (client) => fetchApplications(client, tab, cursor),
    `applications:${tab}:${cursors.join(",")}`,
  );
  // A refused page (stale cursor) retries from the first page; any other failure retries as it is.
  const retry = () => (answer?.status === "rejected" && cursor ? setCursors([]) : reload());
  const choose = (value: string) => {
    const etat = etatOf(value as Tab);
    router.replace(
      { pathname: "/livreurs/candidatures", ...(etat ? { query: { etat } } : {}) },
      { scroll: false },
    );
  };

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const list =
    answer === null ? (
      <Loading>{t("loading")}</Loading>
    ) : answer.status !== "ok" ? (
      <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
    ) : (
      <Card flush className="flex flex-col">
        {answer.items.length === 0 ? (
          <p className="p-5 text-muted">{t(`empty.${tab}`)}</p>
        ) : (
          <Table label={t("caption")} caption={t("caption")} stacked>
            <THead>
              <Tr>
                <Th>{t("columns.candidate")}</Th>
                <Th>{t("columns.phone")}</Th>
                <Th>{t("columns.vehicle")}</Th>
                <Th>{t("columns.received")}</Th>
                <Th>{t("columns.state")}</Th>
              </Tr>
            </THead>
            <TBody>
              {answer.items.map((item) => (
                <ApplicationRow key={item.id} item={item} />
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
    );

  return (
    <>
      <Link href="/livreurs" className="text-sm font-semibold text-orange-dark">
        {t("back")}
      </Link>
      <PageHeader title={t("title")} />
      <Tabs
        label={t("tabsLabel")}
        value={tab}
        onChange={choose}
        className="min-w-0"
        items={TABS.map((value) => ({
          value,
          label: t(`tabs.${value}`),
          content: value === tab ? list : null,
        }))}
      />
    </>
  );
}

/** Lines under one another, on the end side once the row is a card. */
const STACK = "flex flex-col items-start gap-1 @max-[600px]:items-end";

function ApplicationRow({ item }: { item: ApplicationItem }) {
  const t = useTranslations("backoffice.drivers.applications.list");
  const vehicles = useTranslations("backoffice.drivers.vehicles");
  const erased = item.erase_at ? (
    <span className="text-2xs text-muted">
      {t.rich("erasedAfter", { date: () => <DateTime value={item.erase_at!} style="date" /> })}
    </span>
  ) : null;
  return (
    <Tr>
      <Td label={t("columns.candidate")}>
        <span className={STACK}>
          <Link
            href={`/livreurs/candidatures/${item.id}`}
            className="font-medium text-orange-dark underline"
          >
            <Name>{item.full_name}</Name>
          </Link>
          <span className="text-2xs text-muted">
            <Ltr mono>{item.reference}</Ltr>
          </span>
        </span>
      </Td>
      <Td label={t("columns.phone")}>
        <span className={STACK}>
          <Ltr className="whitespace-nowrap">{maskPhone(item.phone) || item.phone}</Ltr>
          {item.same_phone_count > 0 ? (
            <Badge tone="warning">{t("samePhone", { count: item.same_phone_count })}</Badge>
          ) : null}
        </span>
      </Td>
      <Td label={t("columns.vehicle")}>{vehicles(item.vehicle)}</Td>
      <Td label={t("columns.received")}>
        <span className={STACK}>
          <DateTime value={item.submitted_at} />
          {item.status === "received" ? erased : null}
        </span>
      </Td>
      <Td label={t("columns.state")}>
        <span className={STACK}>
          <StatusBadge status={item.status} />
          {item.decided_at ? (
            <span className="text-2xs text-muted">
              <DateTime value={item.decided_at} />
            </span>
          ) : null}
          {item.status === "refused" ? erased : null}
        </span>
      </Td>
    </Tr>
  );
}
