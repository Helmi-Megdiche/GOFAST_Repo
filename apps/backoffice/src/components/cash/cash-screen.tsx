"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { isBackofficeRole } from "@fastgo/domain";
import {
  Alert,
  Button,
  Card,
  Chip,
  KpiTile,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { ltrNumber, Name, Names } from "@/components/format";
import {
  CASH_STATUSES,
  clearFilters,
  filtersToApiQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  parseCashFilters,
  select,
  toggleLate,
  toggleStatus,
  type CashFilters,
} from "@/lib/cash-filters";
import {
  canExportCash,
  cashStatusKey,
  fetchCashSessions,
  hasGapToHandle,
  summarize,
  type CashListAnswer,
  type CashSession,
} from "@/lib/cash";
import { CASH_ALERT_KINDS, type StaffAlertKind } from "@/lib/live";
import { Money } from "../format";
import { useSession } from "../session";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useNow } from "../claims/shared";
import { FilterLine, FilterReset } from "../filter-line";
import { CashPanel } from "./cash-panel";
import { CashExportButton } from "./export-button";
import { CashStatusBadge, CeilingMark } from "./cash-status";
import { useAddressFilters } from "../use-address-filters";

/**
 * A22 (FIN-06, DR27): the cash sessions, newest first. The address is the source of truth: status chips, late, the session open in the
 * side panel and the cursors of the pages already seen. The four tiles add up the sessions of the page shown (the API has no totals).
 * What the API does not return is not drawn. The accountant and management export every page of the filters as a CSV.
 */
export function CashScreen() {
  const t = useTranslations("backoffice.cash");
  const params = useSearchParams();
  const [filters, move, current] = useAddressFilters(
    parseCashFilters(new URLSearchParams(params.toString())),
    filtersToSearch,
  );
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  const [notice, setNotice] = useState<"resolve" | "count" | null>(null);
  // A refusal that must outlive the panel's own state: the session is read again and its filter may no longer match it (GH-466).
  const [stale, setStale] = useState<{ id: string; message: string } | null>(null);
  const now = useNow();
  const go = (next: CashFilters) => {
    setNotice(null);
    move(next);
  };

  // The panel is not part of the read: opening a session does not ask the API again.
  const listKey = filtersToSearch({ ...filters, selected: null });
  const query = filtersToApiQuery(filters);
  // The export reads the filters from the first page: the panel and the cursors change nothing in it.
  const exportFilters = { ...filters, selected: null, cursors: [] };
  const exportKey = filtersToSearch(exportFilters);
  const { answer, reload, refresh } = useRead(
    (client) => fetchCashSessions(client, query),
    listKey,
    ["alert.created", "parcel.status"],
    // Of the alerts, only the cash ones change what is on screen.
    (name, data) =>
      name !== "alert.created" || CASH_ALERT_KINDS.includes(data.kind as StaffAlertKind),
  );
  const retry = () =>
    answer?.status === "rejected" && filters.cursors.length > 0
      ? go({ ...filters, cursors: [] })
      : reload();

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const chosen =
    answer?.status === "ok" ? (answer.items.find((s) => s.id === filters.selected) ?? null) : null;
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          role && canExportCash(role) ? (
            <CashExportButton
              key={exportKey}
              query={filtersToApiQuery(exportFilters)}
              now={now}
              disabled={answer?.status !== "ok" || answer.items.length === 0}
            />
          ) : null
        }
      />
      <FilterBar filters={filters} onChange={go} />
      {notice ? <Alert tone="success">{t(`${notice}.done`)}</Alert> : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
      ) : (
        <>
          <Tiles items={answer.items} now={now} />
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
            <List answer={answer} filters={filters} onChange={go} now={now} />
            {chosen && role && me ? (
              <CashPanel
                key={chosen.id}
                session={chosen}
                role={role}
                personId={me.user_id}
                now={now}
                staleMessage={stale?.id === chosen.id ? stale.message : null}
                onDriverAnswered={(message) => {
                  setStale({ id: chosen.id, message });
                  // The session left `counted`: a status filter without `gapPending` would hide the answer just asked to be read.
                  // It was asked for a while ago: the filters are those of now.
                  const { status } = current();
                  if (status.length > 0 && !status.includes("gapPending"))
                    go(select(clearFilters(current()), chosen.id));
                  else refresh();
                }}
                onClose={() => go(select(filters, null))}
                onDone={(kind) => {
                  setStale(null);
                  setNotice(kind);
                  reload();
                }}
              />
            ) : null}
          </div>
        </>
      )}
    </>
  );
}

function Tiles({ items, now }: { items: CashSession[]; now: number }) {
  const t = useTranslations("backoffice.cash.tiles");
  const sum = summarize(items, now);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <KpiTile
        label={t("expected")}
        value={<Money millimes={sum.expected} />}
        detail={t.rich("desksOnPage", { count: sum.count, n: ltrNumber })}
      />
      <KpiTile
        label={t("counted")}
        value={<Money millimes={sum.counted} />}
        detail={t.rich("desksOnPage", { count: sum.countedCount, n: ltrNumber })}
      />
      <KpiTile
        label={t("gap")}
        value={<Money millimes={sum.gap} />}
        detail={
          sum.gapCount > 0
            ? t.rich("gapOnPage", {
                count: sum.gapCount,
                names: sum.gapDrivers.join(", "), // replaced by <list> below
                list: () => <Names names={sum.gapDrivers} separator={t("nameSeparator")} />,
                n: ltrNumber,
              })
            : t("noGap")
        }
        tone={sum.gapCount > 0 ? "alert" : "default"}
      />
      <KpiTile
        label={t("closed")}
        value={t.rich("closedValue", { closed: sum.closed, total: sum.count, n: ltrNumber })}
        detail={t("onPage")}
      />
    </div>
  );
}

function List({
  answer,
  filters,
  onChange,
  now,
}: {
  now: number;
  answer: Extract<CashListAnswer, { status: "ok" }>;
  filters: CashFilters;
  onChange: (next: CashFilters) => void;
}) {
  const t = useTranslations("backoffice.cash");
  return (
    <Card flush className="flex min-w-0 flex-col">
      {answer.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
          <THead>
            <Tr>
              <Th>{t("columns.driver")}</Th>
              <Th alignEnd>{t("columns.expected")}</Th>
              <Th alignEnd>{t("columns.counted")}</Th>
              <Th alignEnd>{t("columns.gap")}</Th>
              <Th>{t("columns.status")}</Th>
            </Tr>
          </THead>
          <TBody>
            {answer.items.map((session) => (
              <Row
                key={session.id}
                session={session}
                now={now}
                selected={session.id === filters.selected}
                onOpen={() =>
                  onChange(select(filters, session.id === filters.selected ? null : session.id))
                }
              />
            ))}
          </TBody>
        </Table>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
        <p className="text-sm text-muted">
          {t.rich("summary", {
            count: answer.items.length,
            page: filters.cursors.length + 1,
            n: ltrNumber,
          })}
        </p>
        <nav aria-label={t("pagination")} className="flex gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={filters.cursors.length === 0}
            onClick={() => onChange(goPrevious(filters))}
          >
            {t("previous")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={answer.nextCursor === null}
            onClick={() => answer.nextCursor && onChange(goNext(filters, answer.nextCursor))}
          >
            {t("next")}
          </Button>
        </nav>
      </div>
    </Card>
  );
}

function Row({
  session,
  selected,
  onOpen,
  now,
}: {
  now: number;
  session: CashSession;
  selected: boolean;
  onOpen: () => void;
}) {
  const t = useTranslations("backoffice.cash");
  const gap = session.gap_millimes;
  return (
    <Tr
      tone={
        hasGapToHandle(session, now) || session.late ? "error" : selected ? "highlight" : "default"
      }
    >
      <Td label={t("columns.driver")} className="whitespace-nowrap">
        <button
          type="button"
          aria-pressed={selected}
          aria-label={t("open", { name: session.driver.name })}
          onClick={onOpen}
          className="cursor-pointer font-semibold text-orange-dark underline"
        >
          <Name>{session.driver.name}</Name>
        </button>
      </Td>
      <Td alignEnd label={t("columns.expected")}>
        <Money millimes={session.expected.total_millimes} />
      </Td>
      <Td alignEnd label={t("columns.counted")}>
        {session.counted_millimes === null ? "–" : <Money millimes={session.counted_millimes} />}
      </Td>
      <Td alignEnd label={t("columns.gap")}>
        {gap === null ? (
          "–"
        ) : (
          <span className={gap === 0 ? undefined : "font-semibold text-danger"}>
            <Money millimes={gap} />
          </span>
        )}
      </Td>
      <Td label={t("columns.status")}>
        <div className="flex flex-wrap gap-1">
          <CashStatusBadge status={cashStatusKey(session, now)} />
          <CeilingMark session={session} />
        </div>
      </Td>
    </Tr>
  );
}

/** The status chips and the late chip. */
function FilterBar({
  filters,
  onChange,
}: {
  filters: CashFilters;
  onChange: (next: CashFilters) => void;
}) {
  const t = useTranslations("backoffice.cash");
  const status = useTranslations("backoffice.cash.status");
  return (
    <FilterLine label={t("filtersLabel")}>
      <div role="group" aria-label={t("statusLabel")} className="contents">
        {CASH_STATUSES.map((s) => (
          <Chip
            key={s}
            className="px-2!"
            aria-pressed={filters.status.includes(s)}
            onClick={() => onChange(toggleStatus(filters, s))}
          >
            {status(s)}
          </Chip>
        ))}
        <Chip
          className="px-2!"
          aria-pressed={filters.late}
          onClick={() => onChange(toggleLate(filters))}
        >
          {t("late")}
        </Chip>
      </div>
      {filters.status.length > 0 || filters.late ? (
        <FilterReset iconOnly onReset={() => onChange(clearFilters(filters))}>
          {t("reset")}
        </FilterReset>
      ) : null}
    </FilterLine>
  );
}
