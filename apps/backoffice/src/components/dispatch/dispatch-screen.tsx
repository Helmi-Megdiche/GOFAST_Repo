"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  cn,
  Field,
  Ltr,
  PageHeader,
  Select,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { hasAccess, isBackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { roundsSearch } from "@/lib/rounds";
import { todayTunis } from "@/lib/dates";
import {
  SERVICES,
  filtersToQueueQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  parseDispatchFilters,
  select,
  withFilters,
  type DispatchFilters,
} from "@/lib/dispatch-filters";
import {
  assign,
  assignBody,
  REASON_MAX,
  atRefusalAlert,
  AUTO_STATE_TONE,
  dropsKey,
  fetchQueue,
  isFinal,
  refusalKeyOf,
  refusalMessageKey,
  zoneOf,
  type AssignmentCreate,
  type DispatchDriver,
  type DriverCash,
  type QueueItem,
  type Via,
} from "@/lib/dispatch";
import { DateTime, Money } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { isDone } from "../parcels/shared";
import { AutoChoicesSection } from "./auto-choices";
import { AutoDispatchLine, PauseBand, useAutoPause } from "./auto-pause";
import { DriversPanel } from "./drivers-panel";
import { MapCard, type Selection } from "./map/map-card";
import { OnDutyList } from "./map/on-duty-list";
import { OffersCard } from "./offers-card";
import { CashFigures } from "./cash-figures";
import { useMapData } from "./map/use-map-data";
import { useAddressFilters } from "../use-address-filters";

/** Numbers stay left-to-right inside Arabic text: the catalogs wrap them in `<n>`. */
const ltr = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;

type Notice = { tone: "success" | "error"; text: string };
/** `cash`: an approval over the ceiling (R304 D8), with the figures it is given on. */
type Confirm = { driver: DispatchDriver; via: Via; cash?: DriverCash };
type Attempt = { key: string; body: AssignmentCreate; cash?: DriverCash };

/**
 * A06 (BO-06, BO-07, DR07, DR08): the orders waiting for a driver (a pickup, or a delivery to make again, R501 R503), oldest slot first,
 * and the drivers of the chosen order. The address is
 * the source of truth (zone, service, cursors, order). Every role of DR07 reads the queue; the drivers (they carry phones) and the two
 * ways to assign (offer in the app, assigned by phone) are for the DR08 roles. A confirm step comes before each assignment, and the same
 * Idempotency-Key and body go again until the API gives a final answer. The queue reads again on live events; beside it, the live map of
 * the drivers on duty and the rides (BOR1, BO-02, DR07: every role of the queue), which fails alone and never blocks the queue (BO-07).
 */
export function DispatchScreen() {
  const t = useTranslations("backoffice.dispatch");
  const nav = useTranslations("backoffice.nav.items");
  const outcomes = useTranslations("backoffice.parcels.outcome");
  const { state } = useSession();
  const role =
    state.phase === "ready" && state.me && isBackofficeRole(state.me.role) ? state.me.role : null;
  const canAssign = role !== null && hasAccess(role, ["DR08"]);

  const params = useSearchParams();
  const [filters, move, current] = useAddressFilters(
    parseDispatchFilters(new URLSearchParams(params.toString())),
    filtersToSearch,
  );
  const go = (next: DispatchFilters, replace = false) => move(next, replace ? "replace" : "push");

  const queueKey = filtersToSearch({ ...filters, order: null });
  // The zones seen so far: the contract has no list of zones, so the filter offers the ones the queue showed.
  const [zones, setZones] = useState<Record<string, string>>({});
  // Which came first, the start of a queue read or the answer of a pause (useAutoPause).
  const lastOrder = useRef(0);
  const nextOrder = () => ++lastOrder.current;
  const { answer, reload, refresh } = useRead(
    async (client) => {
      const started = nextOrder();
      const read = await fetchQueue(client, filtersToQueueQuery(filters));
      if (read.status === "ok")
        setZones((known) => {
          const next = { ...known };
          for (const item of read.queue.items) next[zoneOf(item).zone_id] = zoneOf(item).zone_name;
          return Object.keys(next).length === Object.keys(known).length ? known : next;
        });
      // `at` is when the queue was read: the waiting times are counted from here, not from each render.
      return { ...read, at: Date.now(), started };
    },
    queueKey,
    ["order.status", "mission.status", "dispatch.pause"],
  );
  const now = answer?.at ?? 0;
  const { client, reload: reloadSession } = useSession();

  // The drivers panel is read again by changing its key after an action.
  const [round, setRound] = useState(0);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const map = useMapData(round);
  // The driver chosen on the map or in the list, under the order selected at that moment. Any change of the order (a row, the browser's
  // Back) drops him, so the map shows that order.
  const [chosen, setDriver] = useState<{ selection: Selection; order: string | null }>({
    selection: null,
    order: filters.order,
  });
  if (chosen.order !== filters.order) setDriver({ selection: null, order: filters.order });
  const driver = chosen.order === filters.order ? chosen.selection : null;
  const chooseDriver = (id: string | null) =>
    setDriver({ selection: id === null ? null : { id }, order: filters.order });
  const [reason, setReason] = useState("");
  const [running, setRunning] = useState(false);
  // An approval was confirmed with no reason: the field says so and takes the focus.
  const [reasonMissing, setReasonMissing] = useState(false);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  // The attempts that have no final answer yet, by order, driver and way: the key and the body are kept for the retry (R202).
  const [attempts, setAttempts] = useState<Record<string, Attempt>>({});

  // Focus goes to the status notice after an action, unless the confirm step stays open (busy, lost answer): then it stays inside the card.
  useEffect(() => {
    if (notice && !confirm) noticeRef.current?.focus();
  }, [notice, confirm]);

  const autoPause = useAutoPause(answer, {
    nextOrder,
    refresh,
    announce: (next) => {
      if (!running) setConfirm(null);
      setNotice(next);
    },
  });

  const selected: QueueItem | null =
    answer?.status === "ok"
      ? (answer.queue.items.find((i) => i.order_id === filters.order) ?? null)
      : null;
  // The leg is part of the choice: the delivery of an order is not a retry of its pickup.
  const attemptId = (c: Confirm) =>
    `${filters.order}|${selected?.leg}|${c.driver.driver_id}|${c.via}|${c.cash ? "approval" : ""}`;
  const pending = confirm ? attempts[attemptId(confirm)] : undefined;

  const choose = (driver: DispatchDriver, via: Via, cash?: DriverCash) => {
    setNotice(null);
    setReason("");
    setReasonMissing(false);
    setConfirm({ driver, via, cash });
  };
  const cancel = () => {
    if (running) return;
    setConfirm(null);
  };

  const send = async () => {
    if (!confirm || !filters.order || !selected || running) return;
    const { leg } = selected;
    const id = attemptId(confirm);
    let attempt = attempts[id];
    if (!attempt) {
      if (confirm.cash && !reason.trim()) {
        setReasonMissing(true);
        reasonRef.current?.focus();
        return;
      }
      attempt = {
        key: crypto.randomUUID(),
        body: assignBody({
          orderId: filters.order,
          driverId: confirm.driver.driver_id,
          via: confirm.via,
          reason,
          approval: confirm.cash ? { reason, cash: confirm.cash } : undefined,
        }),
        cash: confirm.cash,
      };
      const made = attempt;
      setAttempts((all) => ({ ...all, [id]: made }));
    }
    setRunning(true);
    const result = await assign(client, attempt.key, attempt.body);
    setRunning(false);
    if (result.status === "unauthorized") {
      reloadSession();
      return;
    }
    // RV-39: the key goes only on an answer that proves what the server did; a 400, 403, 404 or KEY_REUSED keeps it.
    if (dropsKey(result))
      setAttempts((all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== id)));
    if (result.status === "created") {
      const approved = result.assignment.cash_approved === true;
      const done =
        confirm.via !== "phone"
          ? approved
            ? "approvedOffered"
            : "offered"
          : leg === "delivery"
            ? approved
              ? "approvedAssignedDelivery"
              : "assignedDelivery"
            : approved
              ? "approvedAssigned"
              : "assigned";
      setNotice({ tone: "success", text: t(`result.${done}`, { name: confirm.driver.name }) });
    } else {
      setNotice({
        tone: "error",
        text: t(`refusals.${refusalMessageKey(refusalKeyOf(result), leg)}`),
      });
    }
    if (isFinal(result)) {
      // The order may have moved: read the queue and the drivers again, whatever the answer.
      setConfirm(null);
      if (result.status === "created") go(select(current(), null), true);
      setRound((n) => n + 1);
      reload();
    }
  };

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const alertAfter = answer?.status === "ok" ? answer.queue.refusals_alert_after : null;
  const zoneOptions = { ...zones };
  if (filters.zone && !(filters.zone in zoneOptions))
    zoneOptions[filters.zone] = t("filters.zoneOther");
  const retry = () =>
    answer?.status === "rejected" && filters.cursors.length > 0
      ? go({ ...filters, cursors: [] })
      : reload();

  return (
    <>
      <PageHeader
        title={nav("dispatch")}
        actions={
          <Button
            variant="secondary"
            onClick={() => {
              setNotice(null);
              reload();
              setRound((n) => n + 1);
            }}
          >
            {t("refresh")}
          </Button>
        }
      />
      {autoPause.pause ? (
        <PauseBand
          pause={autoPause.pause}
          running={autoPause.running}
          onResume={canAssign ? autoPause.resume : null}
        />
      ) : null}
      <div
        ref={noticeRef}
        tabIndex={-1}
        aria-live="polite"
        className="outline-offset-2 focus-visible:outline-2"
      >
        {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      </div>
      {answer?.status === "ok" ? (
        <p className="text-sm text-muted">
          {t.rich("counts", {
            n: ltr,
            waiting: answer.queue.counts.waiting,
            onRun: answer.queue.counts.drivers_on_run,
            available: answer.queue.counts.drivers_available,
          })}
        </p>
      ) : null}
      {answer?.status === "ok" && !autoPause.pause ? (
        <AutoDispatchLine
          minutes={answer.queue.auto_dispatch_lead_minutes}
          running={autoPause.running}
          onPause={canAssign ? autoPause.start : null}
        />
      ) : null}
      <Card as="section" aria-label={t("filters.label")} className="grid gap-3 sm:grid-cols-2">
        <Field label={t("filters.zone")}>
          <Select
            value={filters.zone ?? ""}
            onChange={(e) => go(withFilters(filters, { zone: e.target.value || null }))}
          >
            <option value="">{t("filters.zoneAll")}</option>
            {Object.entries(zoneOptions).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
        <ServiceField filters={filters} onChange={go} />
      </Card>
      <OffersCard
        round={round}
        canRemove={canAssign}
        onOutcome={(outcome) => {
          setConfirm(null);
          setNotice({ tone: isDone(outcome) ? "success" : "error", text: outcomes(outcome) });
          setRound((n) => n + 1);
          reload();
        }}
      />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
        <section aria-labelledby="dispatch-queue" className="flex min-w-0 flex-col gap-3">
          <h2 id="dispatch-queue" className="text-h4">
            {t("queue.title")}
          </h2>
          {answer === null ? (
            <Loading>{t("loading")}</Loading>
          ) : answer.status !== "ok" ? (
            <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
          ) : (
            <Card flush className="flex flex-col">
              {answer.queue.items.length === 0 ? (
                <p className="p-5 text-muted">{t("queue.empty")}</p>
              ) : (
                <Table label={t("queue.caption")} caption={t("queue.caption")} stacked>
                  {/* Five columns from 600 px of region: what belongs together is stacked, so the button stays in view. */}
                  <THead>
                    <Tr>
                      <Th className={HEAD}>{t("queue.columns.code")}</Th>
                      <HeadGroup
                        names={[t("queue.columns.waiting"), t("queue.columns.refusals")]}
                      />
                      <HeadGroup
                        names={[
                          t("queue.columns.service"),
                          t("queue.columns.parcels"),
                          t("queue.columns.cod"),
                        ]}
                      />
                      <HeadGroup
                        names={[
                          t("queue.columns.route"),
                          t(
                            answer.queue.items.some((i) => i.leg === "delivery")
                              ? "queue.columns.slotAny"
                              : "queue.columns.slot",
                          ),
                        ]}
                      />
                      {canAssign ? <Th className={HEAD}>{t("queue.columns.action")}</Th> : null}
                    </Tr>
                  </THead>
                  <TBody>
                    {answer.queue.items.map((item) => (
                      <QueueRow
                        now={now}
                        key={item.order_id}
                        item={item}
                        alertAfter={alertAfter}
                        canAssign={canAssign}
                        selected={item.order_id === filters.order}
                        onSelect={() => {
                          setConfirm(null);
                          chooseDriver(null);
                          go(select(filters, item.order_id));
                        }}
                      />
                    ))}
                  </TBody>
                </Table>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
                <p className="text-sm text-muted">
                  {t.rich("queue.summary", {
                    n: ltr,
                    count: answer.queue.items.length,
                    page: filters.cursors.length + 1,
                  })}
                </p>
                <nav aria-label={t("queue.pagination")} className="flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={filters.cursors.length === 0}
                    onClick={() => go(goPrevious(filters))}
                  >
                    {t("queue.previous")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={answer.queue.next_cursor === null}
                    onClick={() =>
                      answer.queue.next_cursor && go(goNext(filters, answer.queue.next_cursor))
                    }
                  >
                    {t("queue.next")}
                  </Button>
                </nav>
              </div>
            </Card>
          )}
        </section>
        <div className="flex min-w-0 flex-col gap-3">
          <MapCard map={map} selection={driver} order={selected} onSelect={chooseDriver} />
          {!canAssign || !filters.order ? (
            <>
              {canAssign ? (
                <p className="text-muted">{t("drivers.prompt")}</p>
              ) : role ? (
                <p className="text-muted">{t("drivers.agentNote")}</p>
              ) : null}
              <OnDutyList map={map} selected={driver?.id ?? null} onSelect={chooseDriver} />
            </>
          ) : !selected ? (
            <>
              {answer === null ? (
                <Loading>{t("drivers.loading")}</Loading>
              ) : answer.status === "ok" ? (
                // The title and the confirm text carry the code of the order: with no row to read it from, nothing is offered.
                <div className="flex flex-col items-start gap-2">
                  <p className="text-muted">{t("drivers.orderNotInPage")}</p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => go(select(filters, null), true)}
                  >
                    {t("drivers.clearSelection")}
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <h2 className="text-h4">
                {t.rich("drivers.title", {
                  code: () => <Ltr mono>{selected.tracking_number}</Ltr>,
                })}
              </h2>
              {confirm ? (
                <ConfirmPanel
                  confirm={confirm}
                  leg={selected.leg}
                  code={selected.tracking_number}
                  cash={pending?.cash ?? confirm.cash}
                  reason={
                    pending
                      ? (pending.body.cash_approval?.reason ?? pending.body.reason ?? "")
                      : reason
                  }
                  reasonRef={reasonRef}
                  reasonMissing={reasonMissing}
                  locked={pending !== undefined}
                  running={running}
                  retry={pending !== undefined}
                  onReason={(value) => {
                    setReason(value);
                    setReasonMissing(false);
                  }}
                  onConfirm={() => void send()}
                  onCancel={cancel}
                />
              ) : null}
              <DriversPanel
                key={`${filters.order}#${round}`}
                orderId={selected.order_id}
                role={role}
                holderId={selected.held_by?.driver_id ?? null}
                busy={running || confirm !== null}
                onChoose={choose}
              />
              <AutoChoicesSection
                key={`choices:${filters.order}#${round}`}
                orderId={selected.order_id}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ServiceField({
  filters,
  onChange,
}: {
  filters: DispatchFilters;
  onChange: (next: DispatchFilters) => void;
}) {
  const t = useTranslations("backoffice.dispatch.filters");
  const offers = useTranslations("offers");
  return (
    <Field label={t("service")}>
      <Select
        value={filters.service ?? ""}
        onChange={(e) =>
          onChange(
            withFilters(filters, { service: SERVICES.find((s) => s === e.target.value) ?? null }),
          )
        }
      >
        <option value="">{t("serviceAll")}</option>
        {SERVICES.map((s) => (
          <option key={s} value={s}>
            {offers(`${s}.name`)}
          </option>
        ))}
      </Select>
    </Field>
  );
}

const tunisDay = (value: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(new Date(value));

function Waiting({ since, now }: { since: string; now: number }) {
  const t = useTranslations("backoffice.dispatch.queue");
  const total = Math.max(0, Math.floor((now - new Date(since).getTime()) / 60_000));
  return (
    <span>
      {total >= 60
        ? t.rich("waitingHours", { n: ltr, hours: Math.floor(total / 60), minutes: total % 60 })
        : t.rich("waitingMinutes", { n: ltr, minutes: total })}
    </span>
  );
}

function SlotWindow({ slot }: { slot: NonNullable<QueueItem["delivery_slot"]> }) {
  const t = useTranslations("backoffice.dispatch.queue");
  return t.rich("slot", {
    from: () => <DateTime value={slot.start_at} />,
    // A slot that ends on another day (Africa/Tunis) shows the date of its end too.
    to: () => (
      <DateTime
        value={slot.end_at}
        style={tunisDay(slot.start_at) === tunisDay(slot.end_at) ? "time" : "dateTime"}
      />
    ),
  });
}

// Above 600 px of region (the table, not the cards): tighter cells, and headers that may wrap.
const HEAD = "@[600px]:px-2 @[600px]:align-bottom @[600px]:whitespace-normal";
// In a card, a long column name wraps on the start side.
const CELL = "@[600px]:px-2 @max-[600px]:[&>span:first-child]:text-start";
/** The lines of one cell; in a card they sit at the end, beside the names of the columns. */
const LINES = "flex flex-col items-start gap-1 group-data-stacked/table:@max-[600px]:items-end";
const SUB = "text-xs text-muted";
// Badge sets `whitespace-nowrap`, which wins over a plain class: the wrap has to be forced.
const WRAP = "rounded-md! whitespace-normal!";
const STACKED_WIDTH =
  "group-data-stacked/table:@max-[600px]:w-auto group-data-stacked/table:@max-[600px]:min-w-0";
type Column = "waiting" | "refusals" | "service" | "parcels" | "route" | "slot" | "slotDelivery";

/** One header for the columns a cell stacks. */
function HeadGroup({ names }: { names: string[] }) {
  return (
    <Th className={HEAD}>
      {names.map((name) => (
        <span key={name} className="block">
          {name}
        </span>
      ))}
    </Th>
  );
}

function QueueRow({
  now,
  item,
  alertAfter,
  canAssign,
  selected,
  onSelect,
}: {
  now: number;
  item: QueueItem;
  alertAfter: number | null;
  canAssign: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.queue");
  const states = useTranslations("backoffice.dispatch.auto.state");
  const offers = useTranslations("offers");
  const alerted = atRefusalAlert(item.refusals, alertAfter);
  const delivery = item.leg === "delivery";
  /** In a card, the name of a cell is the names of its columns. */
  const both = (a: Column, b: Column) => `${t(`columns.${a}`)} · ${t(`columns.${b}`)}`;
  return (
    <Tr tone={selected ? "highlight" : alerted ? "error" : "default"}>
      <Td className={CELL} label={t("columns.code")}>
        <span className={LINES}>
          <Ltr mono className="whitespace-nowrap">
            {item.tracking_number}
          </Ltr>
          {/* Under the code: they take the width of the column and no more (two lines if need be). */}
          {delivery || item.auto_dispatch || item.round ? (
            <span className={cn("w-0 min-w-32", LINES, STACKED_WIDTH)}>
              {item.round ? <RoundLine round={item.round} /> : null}
              {/* R304: with a holder the delivery never left, so it is not one to make again. */}
              {delivery ? (
                <Badge tone="info" className={WRAP}>
                  {item.held_by
                    ? // isolated (FSI, PDI): the dot of "Sami T." stays with the name in Arabic
                      t("heldBy", { name: `\u2068${item.held_by.name}\u2069` })
                    : t("deliveryAgain")}
                </Badge>
              ) : null}
              {/* BO-15 */}
              {item.auto_dispatch ? (
                <Badge tone={AUTO_STATE_TONE[item.auto_dispatch]} className={WRAP}>
                  {states(item.auto_dispatch)}
                </Badge>
              ) : null}
            </span>
          ) : null}
        </span>
      </Td>
      <Td className={CELL} label={both("waiting", "refusals")}>
        <span className={LINES}>
          <Waiting since={item.waiting_since} now={now} />
          <span className={SUB}>{t("refusals", { count: item.refusals })}</span>
          {alerted ? (
            <Badge tone="danger" className={WRAP}>
              {t("alert")}
            </Badge>
          ) : null}
        </span>
      </Td>
      <Td className={CELL} label={[both("service", "parcels"), t("columns.cod")].join(" · ")}>
        <span className={LINES}>
          <span>{offers(`${item.service}.name`)}</span>
          {item.bulky ? <Badge tone="warning">{t("bulky")}</Badge> : null}
          {item.fragile ? <Badge tone="neutral">{t("fragile")}</Badge> : null}
          <span className={SUB}>{t("parcels", { count: item.parcel_count })}</span>
          {item.cod_total_millimes > 0 ? (
            <span className={cn(SUB, "whitespace-nowrap")}>
              <Money millimes={item.cod_total_millimes} />
            </span>
          ) : null}
        </span>
      </Td>
      <Td className={CELL} label={both("route", delivery ? "slotDelivery" : "slot")}>
        <span className={LINES}>
          <span>{t("route", { from: item.departure.zone_name, to: item.arrival.zone_name })}</span>
          {/* One block, so it reads as one sentence. */}
          <span className={SUB}>
            {!delivery ? (
              <SlotWindow slot={item.pickup_slot} />
            ) : item.delivery_slot ? (
              <SlotWindow slot={item.delivery_slot} />
            ) : (
              t("noSlot")
            )}
          </span>
        </span>
      </Td>
      {canAssign ? (
        <Td className={CELL} label={t("columns.action")}>
          <Button
            size="sm"
            variant={selected ? "primary" : "secondary"}
            aria-pressed={selected}
            aria-label={t("selectAria", { code: item.tracking_number })}
            className="@[600px]:h-auto @[600px]:min-h-9 @[600px]:px-2 @[600px]:py-1 @[600px]:leading-tight @[600px]:whitespace-normal"
            onClick={onSelect}
          >
            {t("select")}
          </Button>
        </Td>
      ) : null}
    </Tr>
  );
}

/** BO-15, A07: the round this order waits in. */
function RoundLine({ round }: { round: NonNullable<QueueItem["round"]> }) {
  const t = useTranslations("backoffice.dispatch.queue");
  const search = roundsSearch({ day: tunisDay(round.start_at), round: round.id });
  return (
    <span className="text-xs">
      <Link href={`/tournees?${search}`} className="underline">
        {t.rich("inRound", {
          name: () => <bdi>{round.name}</bdi>,
          // the date too when the round is not today
          time: () => (
            <DateTime
              value={round.start_at}
              style={tunisDay(round.start_at) === todayTunis() ? "time" : "dateTime"}
            />
          ),
        })}
      </Link>
    </span>
  );
}

function ConfirmPanel({
  confirm,
  leg,
  code,
  cash,
  reason,
  reasonRef,
  reasonMissing,
  locked,
  running,
  retry,
  onReason,
  onConfirm,
  onCancel,
}: {
  confirm: Confirm;
  leg: QueueItem["leg"];
  code: string;
  /** Set for an approval over the ceiling: its figures, and a reason that is required. */
  cash: DriverCash | undefined;
  reason: string;
  reasonRef: React.Ref<HTMLTextAreaElement>;
  reasonMissing: boolean;
  /** The request of a first try is kept for the retry: its reason cannot change. */
  locked: boolean;
  running: boolean;
  retry: boolean;
  onReason: (value: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.confirm");
  const phone = confirm.via === "phone";
  const title = t(cash ? "titleApproval" : phone ? "titlePhone" : "titleOffer");
  const actions = useRef<HTMLDivElement>(null);
  // The buttons are disabled while the request runs, which drops the focus: it comes back to the card for a retry (and Escape works).
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) actions.current?.querySelector("button")?.focus();
    wasRunning.current = running;
  }, [running]);
  return (
    <Card
      as="section"
      aria-label={title}
      className="flex flex-col gap-3 border-orange"
      onKeyDown={(e: React.KeyboardEvent) => {
        // Escape cancels the step, except while a request runs: the answer must be read first.
        if (e.key === "Escape") {
          e.preventDefault();
          if (!running) onCancel();
        }
      }}
    >
      <h3 className="text-h4">{title}</h3>
      <p className="text-sm">
        {t.rich(`${phone ? "textPhone" : "textOffer"}${leg === "delivery" ? "Delivery" : ""}`, {
          // isolated (FSI, PDI): the dot of "Sami T." stays with the name in Arabic
          name: `\u2068${confirm.driver.name}\u2069`,
          code: () => <Ltr mono>{code}</Ltr>,
        })}
      </p>
      {confirm.driver.reasons.includes("onLeave") ? (
        <Alert tone="warning">{t("onLeave")}</Alert>
      ) : null}
      {cash ? (
        <>
          <CashFigures cash={cash} confirm />
          <Field
            label={t("approvalReason")}
            hint={t("approvalHint", { max: REASON_MAX })}
            error={reasonMissing ? t("approvalRequired") : undefined}
            required
          >
            <Textarea
              ref={reasonRef}
              value={reason}
              maxLength={REASON_MAX}
              disabled={locked || running}
              onChange={(e) => onReason(e.target.value)}
            />
          </Field>
          <p className="text-sm font-medium">{t("approvalScope")}</p>
        </>
      ) : phone ? (
        <Field label={t("reason")} hint={t("reasonHint", { max: REASON_MAX })}>
          <Textarea
            value={reason}
            maxLength={REASON_MAX}
            disabled={locked || running}
            onChange={(e) => onReason(e.target.value)}
          />
        </Field>
      ) : null}
      <div ref={actions} className="flex flex-wrap gap-2">
        <Button disabled={running} onClick={onConfirm}>
          {running ? t("sending") : retry ? t("retry") : t(cash ? "approve" : "confirm")}
        </Button>
        <Button variant="ghost" disabled={running} autoFocus onClick={onCancel}>
          {t("cancel")}
        </Button>
      </div>
    </Card>
  );
}
