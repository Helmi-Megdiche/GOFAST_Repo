"use client";

import { useTranslations } from "next-intl";
import {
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
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import {
  SERVICES,
  goNext,
  goPrevious,
  select,
  withFilters,
  type DispatchFilters,
} from "@/lib/dispatch-filters";
import { atRefusalAlert, AUTO_STATE_TONE, type QueueItem } from "@/lib/dispatch";
import { Money } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { AutoChoicesSection } from "./auto-choices";
import { AutoDispatchLine, PauseBand } from "./auto-pause";
import { ColumnsView } from "./columns/columns-view";
import { NoticeAlert } from "./columns/notice-slot";
import { ConfirmPanel } from "./confirm-panel";
import { DriversPanel } from "./drivers-panel";
import { LazyMapCard } from "./map/lazy-map-card";
import { OnDutyList } from "./map/on-duty-list";
import { OffersCard } from "./offers-card";
import { RoundLine, SlotWindow } from "./queue-facts";
import { useDispatch, type Dispatch } from "./use-dispatch";
import { useDispatchView, ViewSwitch } from "./view-switch";

/** Numbers stay left-to-right inside Arabic text: the catalogs wrap them in `<n>`. */
const ltr = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;

/**
 * A06 (BO-06, BO-07, DR07, DR08): the orders waiting for a driver (a pickup, or a delivery to make again, R501 R503), oldest slot first,
 * and the drivers of the chosen order. The address is
 * the source of truth (zone, service, cursors, order). Every role of DR07 reads the queue; the drivers (they carry phones) and the two
 * ways to assign (offer in the app, assigned by phone) are for the DR08 roles. A confirm step comes before each assignment, and the same
 * Idempotency-Key and body go again until the API gives a final answer. The queue reads again on live events; beside it, the live map of
 * the drivers on duty and the rides (BOR1, BO-02, DR07: every role of the queue), which fails alone and never blocks the queue (BO-07).
 */
export function DispatchScreen() {
  const dispatch = useDispatch();
  // Null until the stored choice is read, so the other layout never shows first.
  const view = useDispatchView();
  if (dispatch.answer?.status === "forbidden") return <ForbiddenPage />;
  if (view === null) return null;
  return view === "columns" ? <ColumnsView d={dispatch} /> : <PresentView d={dispatch} />;
}

/** The layout the screen opens with. */
function PresentView({ d }: { d: Dispatch }) {
  const t = useTranslations("backoffice.dispatch");
  const nav = useTranslations("backoffice.nav.items");
  const {
    role,
    canAssign,
    filters,
    go,
    answer,
    now,
    alertAfter,
    zoneOptions,
    retry,
    refreshAll,
    selected,
    selectOrder,
    round,
    map,
    driver,
    chooseDriver,
    autoPause,
    confirm,
    pending,
    reason,
    changeReason,
    reasonRef,
    reasonMissing,
    running,
    choose,
    cancel,
    send,
    notice,
    noticeRef,
    failure,
    offerOutcome,
  } = d;

  return (
    <>
      <PageHeader
        title={nav("dispatch")}
        actions={
          <>
            <ViewSwitch view="present" />
            <Button variant="secondary" onClick={refreshAll}>
              {t("refresh")}
            </Button>
          </>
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
        <NoticeAlert notice={notice} />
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
      <OffersCard round={round} canRemove={canAssign} onOutcome={offerOutcome} />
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
                  {/* Five columns from 480 px of region: what belongs together is stacked, so the button stays in view. */}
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
                        onSelect={() => selectOrder(item.order_id)}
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
          <LazyMapCard map={map} selection={driver} order={selected} onSelect={chooseDriver} />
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
                  onReason={changeReason}
                  onConfirm={() => void send()}
                  onCancel={cancel}
                  error={failure}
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

// Above 480 px of region (the table, not the cards): tighter cells, and headers that may wrap.
const HEAD = "@cards:px-2 @cards:align-bottom @cards:whitespace-normal";
// In a card, a long column name wraps on the start side.
const CELL = "@cards:px-2 @max-cards:[&>span:first-child]:text-start";
/** The lines of one cell; in a card they sit at the end, beside the names of the columns. */
const LINES = "flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end";
const SUB = "text-xs text-muted";
// Badge sets `whitespace-nowrap`, which wins over a plain class: the wrap has to be forced.
const WRAP = "rounded-md! whitespace-normal!";
const STACKED_WIDTH =
  "group-data-stacked/table:@max-cards:w-auto group-data-stacked/table:@max-cards:min-w-0";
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
            className="@cards:h-auto @cards:min-h-9 @cards:px-2 @cards:py-1 @cards:leading-tight @cards:whitespace-normal"
            onClick={onSelect}
          >
            {t("select")}
          </Button>
        </Td>
      ) : null}
    </Tr>
  );
}
