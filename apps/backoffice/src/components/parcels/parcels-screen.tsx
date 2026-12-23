"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Badge,
  Button,
  Card,
  Icon,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DELIVERY_ATTEMPTS_MAX } from "@fastgo/domain";
import { Link, useRouter } from "@/i18n/navigation";
import { canReadClaims } from "@/lib/claims";
import { canMoveParcel } from "@/lib/incidents";
import {
  QUEUES,
  deadlineOf,
  fetchParcel,
  fetchParcelQueue,
  queueTab,
  type ParcelDetail,
  type ParcelQueue,
  type ParcelRow,
  type QueueCounts,
  nextLabel,
} from "@/lib/parcels";
import { DateTime, Money, ltrNumber } from "../format";
import { ReturnDialog, type MoveOutcome } from "../incidents/deliveries-tab";
import { useRole } from "../orders/order-actions";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { ScanDialog } from "./scan-dialog";
import { Notice, type ParcelOutcome } from "./shared";

/**
 * A08 (BO-08, BO-09, DR09, DR10): five queues of parcels, in the address (`?file=`), and the scan of one parcel. The list is read again on
 * live events. Pages seen are a stack of cursors.
 */
export function ParcelsScreen() {
  const tab = queueTab(useSearchParams());
  // A tab is a screen of its own: its pages and its notice start again.
  const [counts, setCounts] = useState<QueueCounts | null>(null);
  return <Queue key={tab} tab={tab} counts={counts} onCounts={setCounts} />;
}

function Queue({
  tab,
  counts,
  onCounts,
}: {
  tab: ParcelQueue;
  counts: QueueCounts | null;
  onCounts: (counts: QueueCounts) => void;
}) {
  const t = useTranslations("backoffice.parcels");
  const list = useTranslations("backoffice.orders.list");
  const [cursors, setCursors] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [notice, setNotice] = useState<{ outcome: ParcelOutcome } | null>(null);
  const [giveBack, setGiveBack] = useState<ParcelDetail | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const router = useRouter();
  const { client, reload: reloadSession } = useSession();
  const cursor = cursors.at(-1);
  const { answer, reload } = useRead(
    async (api) => {
      const read = await fetchParcelQueue(api, tab, cursor);
      if (read.status === "ok" && read.counts) onCounts(read.counts);
      // `at` is when the list was read: the deadlines are judged from here.
      return { ...read, at: Date.now() };
    },
    `${tab}:${cursors.join(">")}`,
    ["parcel.status", "mission.status", "alert.created"],
  );

  // "Décider": the parcel is read for its return fee, then the return step opens here. If it cannot be, its page says why.
  const decide = async (row: ParcelRow) => {
    if (opening) return;
    setOpening(row.parcel_id);
    setNotice(null);
    const read = await fetchParcel(client, row.parcel_id);
    setOpening(null);
    if (read.status === "unauthorized") return reloadSession();
    if (read.status === "ok" && ["delivery_failed", "at_depot"].includes(read.parcel.status))
      setGiveBack(read.parcel);
    else router.push(`/colis/${row.parcel_id}`);
  };
  const returned = (outcome: MoveOutcome) => {
    setNotice({ outcome });
    reload();
  };
  const retry = () =>
    answer?.status === "rejected" && cursors.length > 0 ? setCursors([]) : reload();

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          <Button variant="secondary" onClick={() => setScanning(true)}>
            <Icon name="scan" className="size-4" />
            {t("scan.open")}
          </Button>
        }
      />
      <nav aria-label={t("tabs.label")} className="flex flex-wrap gap-x-1 border-b border-line">
        {QUEUES.map((name) => (
          <Link
            key={name}
            href={{ pathname: "/colis", query: { file: name } }}
            aria-current={tab === name ? "page" : undefined}
            className={`-mb-px border-b-2 px-3.5 py-2.5 text-sm whitespace-nowrap ${
              tab === name
                ? "border-orange font-semibold text-ink"
                : "border-transparent font-medium text-muted"
            }`}
          >
            {t(`tabs.${name}`)}
            {counts ? <> {t.rich("tabs.count", { count: counts[name], n: ltrNumber })}</> : null}
          </Link>
        ))}
      </nav>
      {notice ? <Notice notice={notice} /> : null}
      {answer === null ? (
        <Loading>{t("list.loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("list.error")} retry={list("retry")} onRetry={retry} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t("list.empty")}</p>
          ) : (
            <Table label={t(`tabs.${tab}`)} caption={t(`tabs.${tab}`)} stacked>
              <THead>
                <Tr>
                  <Th>{t("list.columns.parcel")}</Th>
                  <Th>{t("list.columns.client")}</Th>
                  <Th>{t("list.columns.reason")}</Th>
                  <Th>{t("list.columns.attempts")}</Th>
                  <Th>{t("list.columns.next")}</Th>
                  <Th>{t("list.columns.deadline")}</Th>
                  <Th>{t("list.columns.actions")}</Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((row) => (
                  <Row
                    key={row.parcel_id}
                    row={row}
                    toValidate={tab === "agent_validation"}
                    now={answer.at}
                    opening={opening === row.parcel_id}
                    onDecide={() => void decide(row)}
                  />
                ))}
              </TBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
            <p className="text-sm text-muted">
              {t("list.summary", { count: answer.items.length, page: cursors.length + 1 })}
            </p>
            <nav aria-label={list("pagination")} className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={cursors.length === 0}
                onClick={() => setCursors((c) => c.slice(0, -1))}
              >
                {list("previous")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={answer.nextCursor === null}
                onClick={() => answer.nextCursor && setCursors((c) => [...c, answer.nextCursor!])}
              >
                {list("next")}
              </Button>
            </nav>
          </div>
        </Card>
      )}
      {scanning ? <ScanDialog onClose={() => setScanning(false)} /> : null}
      {giveBack ? (
        <ReturnDialog
          parcel={giveBack}
          from={giveBack.status}
          note={<ReturnFee millimes={giveBack.return_fee_millimes} />}
          onClose={() => setGiveBack(null)}
          onDone={returned}
        />
      ) : null}
    </>
  );
}

/** R504: the return fee the order announced. */
export function ReturnFee({ millimes }: { millimes: number }) {
  const t = useTranslations("backoffice.parcels.action");
  return millimes > 0 ? t.rich("fee", { amount: () => <Money millimes={millimes} /> }) : t("noFee");
}

export function Deadline({ at, now }: { at: string | null | undefined; now: number }) {
  const t = useTranslations("backoffice.parcels.deadline");
  const when = deadlineOf(at, now);
  if (!at || !when) return "–";
  if (when === "past") return <Badge tone="danger">{t("past")}</Badge>;
  return when === "later" ? <DateTime value={at} /> : t(when);
}

export const NEXT_TONES = {
  validateLoss: "danger",
  awaitRecipient: "warning",
  awaitMerchant: "warning",
  newAttempt: "info",
  decideReturn: "danger",
  handBack: "warning",
} as const;

const LINK =
  "inline-flex h-9 items-center rounded-lg border border-line px-3 text-xs font-semibold";

function Row({
  row,
  toValidate,
  now,
  opening,
  onDecide,
}: {
  row: ParcelRow;
  /** LIV-07: in this queue the next step is the call, whatever else the parcel waits for. */
  toValidate: boolean;
  now: number;
  opening: boolean;
  onDecide: () => void;
}) {
  const t = useTranslations("backoffice.parcels");
  const reasons = useTranslations("parcels.failure");
  const role = useRole();
  const next = row.next_action ?? null;
  const decide = next === "decideReturn" && role !== null && canMoveParcel(role);
  const ticket = row.claim_ref && role !== null && canReadClaims(role) ? row.claim_ref : null;
  const code = row.barcode;
  return (
    <Tr tone={next === "decideReturn" ? "error" : "default"}>
      <Td label={t("list.columns.parcel")}>
        <Link
          href={`/colis/${row.parcel_id}`}
          aria-label={t("list.openLabel", { code })}
          className="font-semibold whitespace-nowrap text-ink underline"
        >
          <Ltr mono>{code}</Ltr>
        </Link>
      </Td>
      <Td label={t("list.columns.client")}>
        <bdi>{row.sender_name ?? "–"}</bdi>
      </Td>
      <Td label={t("list.columns.reason")}>
        {row.last_failure ? reasons(row.last_failure.reason_code) : "–"}
      </Td>
      <Td label={t("list.columns.attempts")}>
        <span className="whitespace-nowrap">
          {t.rich("attempts", { count: row.attempts, max: DELIVERY_ATTEMPTS_MAX, n: ltrNumber })}
        </span>
      </Td>
      <Td label={t("list.columns.next")}>
        <span className="flex flex-wrap items-center gap-1.5 group-data-stacked/table:@max-[600px]:justify-end">
          {toValidate ? (
            <Badge tone="warning">{t("next.validateByPhone")}</Badge>
          ) : next ? (
            <Badge tone={NEXT_TONES[next]}>{t(`next.${nextLabel(row)!}`)}</Badge>
          ) : null}
          {row.claim_ref ? <Badge tone="danger">{t("claimOpen")}</Badge> : null}
          {!toValidate && !next && !row.claim_ref ? "–" : null}
        </span>
      </Td>
      <Td label={t("list.columns.deadline")}>
        <Deadline at={row.deadline_at} now={now} />
      </Td>
      <Td label={t("list.columns.actions")}>
        <span className="flex flex-wrap gap-2 group-data-stacked/table:@max-[600px]:justify-end">
          {decide ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={opening}
              aria-busy={opening}
              onClick={onDecide}
              aria-label={t("list.decideLabel", { code })}
            >
              {t("list.decide")}
            </Button>
          ) : null}
          {ticket ? (
            <Link
              href={`/reclamations/${ticket}`}
              aria-label={t("list.ticketLabel", { code })}
              className={LINK}
            >
              {t("list.ticket")}
            </Link>
          ) : null}
          {!decide && !ticket ? (
            <Link
              href={`/colis/${row.parcel_id}`}
              aria-label={t("list.viewLabel", { code })}
              className={LINK}
            >
              {t("list.view")}
            </Link>
          ) : null}
        </span>
      </Td>
    </Tr>
  );
}
