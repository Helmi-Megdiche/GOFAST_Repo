"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  KeyValue,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Timeline,
  TimelineItem,
  Tr,
} from "@fastgo/ui";
import { FINAL_ORDER_STATES, formatKg, formatPhone, type ProofLevel } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import { canEdit } from "@/lib/edit-order";
import { sameId } from "@/lib/live";
import { canReadCustomerOrders } from "@/lib/customers";
import { canReadCompany } from "@/lib/merchants";
import { canOpen } from "@/lib/nav";
import { canCancel, canConfirm, canceledFeeKey } from "@/lib/order-actions";
import { fetchOrder, type OrderDetail } from "@/lib/orders";
import { canPrintLabels, isLabelPrintable, labelsHref } from "@/lib/parcels";
import { LabelPrint } from "../label-print";
import { DateTime, Money } from "../format";
import { CancelDialog, ConfirmDialog, OutcomeNotice, useRole, type Outcome } from "./order-actions";
import { DiscountTerm } from "./discount-term";
import { OrderNotes, useNoteDraft, type NoteDraft } from "./order-notes";
import { OrderStatusBadge } from "./order-status";
import { ForbiddenPage, Loading, ReadError } from "./read-states";
import { useRead } from "./use-read";

type Parcel = OrderDetail["parcels"][number];
type Party = OrderDetail["sender"];
type Actor = OrderDetail["events"][number]["actor"];
type Staff = NonNullable<OrderDetail["staff"]>;

const PROOF_TEXT = {
  codeOrPhotoWithPosition: "codeOrPhotoPosition",
  codeOrSignatureAndPhoto: "codeOrSignaturePhoto",
  codeOrAgentPhoneWithSignatureAndPhoto: "codeElseAgentPhone",
} as const satisfies Record<ProofLevel, string>;

/**
 * A03 (BO-03, DR03): one order. Both parties, the parcels with their states, the price lines, the driver of the active mission
 * (`staff`) and the history from `events`, with who made each step (`actor`). Not drawn, because the order does not carry them: the
 * driver's vehicle and cash. ZB7: the internal notes are their own read (order-notes.tsx). Lateness and assign are not on this page
 * either. 26c-2 adds Confirm (DR05) and Cancel (DR06), each with a dialog and one request.
 */
export function OrderDetailScreen({ id }: { id: string }) {
  // Nothing said or typed about one order is carried to another.
  return <OrderScreen key={id} id={id} />;
}

function OrderScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.orders.detail");
  // Live (LIVE2): a change of this order, of one of its parcels or of one of its missions reads it again, quietly. The missions count: a
  // driver who arrives at the pickup changes what a cancel costs, and no order or parcel event says so.
  const { answer, reload } = useRead(
    (client) => fetchOrder(client, id),
    id,
    ["order.status", "parcel.status", "mission.status"],
    (_name, data) => sameId(data.order_id, id),
  );
  // What the last action answered. It lives here, not in the order: the order is read again after each action and the notice stays.
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // ZB7: the note being written, which stays for the same reason.
  const note = useNoteDraft(id);
  const acted = (next: Outcome) => {
    setOutcome(next);
    reload();
  };
  return (
    <>
      <Link href="/commandes" className="text-sm font-semibold text-orange-dark">
        {t("back")}
      </Link>
      {outcome ? <OutcomeNotice outcome={outcome} /> : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status === "forbidden" ? (
        <ForbiddenPage />
      ) : answer.status === "notFound" ? (
        <>
          <PageHeader title={t("notFound.title")} />
          <Card>
            <p className="text-muted">{t("notFound.text")}</p>
          </Card>
        </>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Found order={answer.order} onOutcome={acted} note={note} />
      )}
    </>
  );
}

function Found({
  order,
  onOutcome,
  note,
}: {
  order: OrderDetail;
  onOutcome: (outcome: Outcome) => void;
  note: NoteDraft;
}) {
  const t = useTranslations("backoffice.orders.detail");
  const actions = useTranslations("backoffice.orders.actions");
  const edit = useTranslations("backoffice.orders.edit");
  const role = useRole();
  const locale = useLocale() as Locale;
  const printable = order.parcels.some(isLabelPrintable);
  const [dialog, setDialog] = useState<"confirm" | "cancel" | null>(null);
  const offers = useTranslations("offers");
  const payments = useTranslations("order.review.payments");
  const lines = useTranslations("orders.detail.priceLines");
  const price = useTranslations("order.price");
  const travelFees = order.cancel_option.travel_fees_millimes ?? 0;
  const orders = useTranslations("orders");
  const final = FINAL_ORDER_STATES.includes(order.status);
  const showEta = order.eta_at !== null && !final && order.status !== "pickup_failed";
  const history = [...order.events].reverse();
  const staff = order.staff;

  return (
    <>
      <PageHeader
        title={order.tracking_number}
        subtitle={t.rich("created", { date: () => <DateTime value={order.created_at} /> })}
        actions={
          // Aligned at the top: the hint under the label format must not move the other buttons.
          <div className="flex flex-wrap items-start gap-2">
            <span className="flex min-h-9 items-center">
              <OrderStatusBadge status={order.status} />
            </span>
            {staff?.recurring_order ? (
              <RecurringMark customerId={staff.recurring_order.customer_record_id} />
            ) : null}
            {role && canConfirm(role, order.status) ? (
              <Button size="sm" onClick={() => setDialog("confirm")}>
                {actions("confirm")}
              </Button>
            ) : null}
            {role && canEdit(role, order.status) ? (
              <Button
                as={Link}
                href={`/commandes/${order.id}/modifier`}
                size="sm"
                variant="secondary"
              >
                {edit("open")}
              </Button>
            ) : null}
            {role && canPrintLabels(role) && printable ? (
              <LabelPrint>
                {(format) => (
                  <Button
                    as="a"
                    size="sm"
                    variant="secondary"
                    href={labelsHref(order.id, locale, format)}
                    download
                    aria-label={t("printLabelsOf", { number: order.tracking_number })}
                  >
                    {t("printLabels")}
                  </Button>
                )}
              </LabelPrint>
            ) : null}
            {role && canCancel(role, order.status, order.cancel_option.option) ? (
              <Button size="sm" variant="danger" onClick={() => setDialog("cancel")}>
                {actions("cancel")}
              </Button>
            ) : null}
          </div>
        }
      />
      <ConfirmDialog
        order={order}
        open={dialog === "confirm"}
        onClose={() => setDialog(null)}
        onOutcome={onOutcome}
      />
      <CancelDialog
        order={order}
        open={dialog === "cancel"}
        onClose={() => setDialog(null)}
        onOutcome={onOutcome}
      />
      {order.address_unconfirmed ? <Alert tone="warning">{t("addressUnconfirmed")}</Alert> : null}
      {order.status === "received" && order.staff?.hold_reasons.length ? (
        <Alert tone="warning">
          {order.staff.hold_reasons.map((reason) => (
            <p key={reason}>{t(`holdReasons.${reason}`)}</p>
          ))}
        </Alert>
      ) : null}
      {order.loss_reported ? <Alert tone="warning">{orders("detail.lossReported")}</Alert> : null}
      {order.cancel ? (
        <Alert tone="info">
          <p>{t.rich("canceled", { date: () => <DateTime value={order.cancel!.at} /> })}</p>
          <p>
            {t.rich(`cancelFee.${canceledFeeKey(order)}`, {
              amount: () =>
                order.cancel!.fee_millimes === null ? null : (
                  <Money millimes={order.cancel!.fee_millimes} />
                ),
            })}
          </p>
          {travelFees > 0 ? (
            <p>{t.rich("cancelFee.travelFees", { fee: () => <Money millimes={travelFees} /> })}</p>
          ) : null}
        </Alert>
      ) : null}

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-6">
          <Card as="section" aria-labelledby="parties-title" className="flex flex-col gap-4">
            <h2 id="parties-title" className="sr-only">
              {t("parties")}
            </h2>
            <div className="grid gap-5 sm:grid-cols-2">
              <PartyBlock title={t("pickup")} party={order.sender} zone={order.departure.zone_name}>
                <p className="text-sm text-muted">
                  {t.rich("slot", {
                    start: () => <DateTime value={order.pickup_slot.start_at} />,
                    end: () => <DateTime value={order.pickup_slot.end_at} style="time" />,
                  })}
                </p>
              </PartyBlock>
              <PartyBlock
                title={t("delivery")}
                party={order.recipient}
                zone={order.arrival.zone_name}
              >
                {showEta ? (
                  <p className="text-sm text-muted">
                    {t.rich("eta", { date: () => <DateTime value={order.eta_at!} /> })}
                  </p>
                ) : null}
              </PartyBlock>
            </div>
          </Card>

          <Card as="section" aria-labelledby="parcels-title" flush>
            <h2 id="parcels-title" className="px-5 pt-5 pb-3 text-h4">
              {t("parcels", { count: order.parcels.length })}
            </h2>
            <ParcelsTable parcels={order.parcels} />
          </Card>

          <Card as="section" aria-labelledby="history-title" className="flex flex-col gap-3">
            <h2 id="history-title" className="text-h4">
              {t("history")}
            </h2>
            <Timeline aria-labelledby="history-title">
              {history.map((event, index) => (
                <TimelineItem
                  key={`${event.at}-${event.status}-${index}`}
                  state={index === 0 && !final ? "current" : "done"}
                >
                  <b className="font-semibold">{orders(`status.${event.status}`)}</b>
                  <br />
                  <span className="text-muted">
                    <StepBy at={event.at} actor={event.actor} />
                  </span>
                </TimelineItem>
              ))}
            </Timeline>
          </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <Card as="aside" aria-labelledby="price-title" className="flex flex-col gap-3">
            <h2 id="price-title" className="text-h4">
              {t("price")}
            </h2>
            <KeyValue
              items={[
                ...order.lines.flatMap((line) => {
                  // R207: each surcharge by its name, in place of the line that sums them.
                  if (line.kind === "surcharge" && order.surcharges?.length)
                    return order.surcharges.map((part) => ({
                      term: price("lines.namedSurcharge", {
                        name: price(`surchargeNames.${part.code}`),
                      }),
                      value: <Money millimes={part.millimes} />,
                    }));
                  return [
                    {
                      term:
                        line.kind === "discount" && order.promo_code ? (
                          <DiscountTerm code={order.promo_code} />
                        ) : (
                          lines(line.kind)
                        ),
                      value:
                        line.millimes === null ? (
                          t("lineNotConfirmed")
                        ) : (
                          <Money millimes={line.millimes} />
                        ),
                    },
                  ];
                }),
                { term: <b>{t("total")}</b>, value: <Money millimes={order.total_millimes} /> },
                {
                  term: t("codTotal"),
                  value:
                    order.cod_total_millimes > 0 ? (
                      <Money millimes={order.cod_total_millimes} />
                    ) : (
                      t("codNone")
                    ),
                },
                { term: t("service"), value: offers(`${order.service}.name`) },
                { term: t("payment"), value: payments(`${order.payment_mode}.title`) },
                { term: t("freightPayer"), value: t(`freightPayers.${order.freight_payer}`) },
                ...(order.fragile ? [{ term: t("fragile"), value: t("yes") }] : []),
              ]}
            />
            {order.weight_price ? (
              <p className="border-t border-line pt-3 text-sm">
                {t.rich(`weightPrice.${order.weight_price.status}`, {
                  amount: () => <Money millimes={order.weight_price!.total_millimes} />,
                  date: () => (
                    <DateTime
                      value={order.weight_price!.answered_at ?? order.weight_price!.asked_at}
                    />
                  ),
                })}
              </p>
            ) : null}
          </Card>
          {staff && (staff.driver || !final) ? <DriverCard staff={staff} /> : null}
          <OrderNotes orderId={order.id} draft={note} />
        </div>
      </div>
    </>
  );
}

/**
 * The time of a step and who made it (mockup A03, "13 h 40, Mehdi"). With no name the kind stands alone: the account may be closed (R105,
 * RV-18) or simply have none yet (a customer of the Android app), and the API does not say which.
 */
function StepBy({ at, actor }: { at: string; actor: Actor }) {
  const t = useTranslations("backoffice.orders.detail");
  const date = () => <DateTime value={at} />;
  if (!actor) return date();
  if (actor.kind === "system") return t.rich("by.system", { date });
  if (actor.name === null) return t.rich(`byNoName.${actor.kind}`, { date });
  return t.rich(`by.${actor.kind}`, { date, name: () => <bdi>{actor.name}</bdi> });
}

/** CMD-11: a recurrence placed this order. It leads to the customer's recurring orders for who may open the customer. */
function RecurringMark({ customerId }: { customerId: string }) {
  const t = useTranslations("backoffice.orders.detail.recurring");
  const role = useRole();
  if (!role || !canReadCompany(role) || !canReadCustomerOrders(role))
    return <Badge tone="info">{t("mark")}</Badge>;
  return (
    <Link
      href={`/clients/${customerId}?onglet=recurrentes`}
      aria-label={t("open")}
      className="inline-flex rounded-full hover:opacity-80"
    >
      <Badge tone="info" icon="ar">
        {t("mark")}
      </Badge>
    </Link>
  );
}

/** The driver of the active mission and where that mission is. */
function DriverCard({ staff }: { staff: Staff }) {
  const t = useTranslations("backoffice.orders.detail.driverCard");
  const role = useRole();
  const { driver, active_mission: mission } = staff;
  const phone = driver ? formatPhone(driver.phone) || driver.phone : "";
  return (
    <Card as="section" aria-labelledby="driver-title" className="flex flex-col gap-3">
      <h2 id="driver-title" className="text-h4">
        {t("title")}
      </h2>
      {driver ? (
        <div className="flex items-start gap-3">
          <Avatar name={driver.name} tone="navy" />
          <div className="flex min-w-0 flex-col gap-1 text-sm">
            <p className="font-semibold">
              {role && canOpen(role, "livreurs") ? (
                <Link href={`/livreurs/${driver.id}`} className="text-orange-dark underline">
                  <bdi>{driver.name}</bdi>
                </Link>
              ) : (
                <bdi>{driver.name}</bdi>
              )}
            </p>
            {mission ? (
              <p className="text-muted">{t(`mission.${mission.kind}.${mission.status}`)}</p>
            ) : null}
            <a
              href={`tel:${driver.phone}`}
              aria-label={t("call", { name: driver.name, phone })}
              className="self-start text-orange-dark underline"
            >
              <Ltr>{phone}</Ltr>
            </a>
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted">{t("none")}</p>
      )}
    </Card>
  );
}

function PartyBlock({
  title,
  party,
  zone,
  children,
}: {
  title: string;
  party: Party;
  zone: string;
  children?: React.ReactNode;
}) {
  const t = useTranslations("backoffice.orders.detail");
  const account = useTranslations("account");
  const locale = useLocale();
  const place = new Intl.ListFormat(locale, { style: "narrow", type: "unit" }).format(
    [party.city, zone].filter((v, i, a): v is string => !!v && a.indexOf(v) === i),
  );
  return (
    <section className="flex min-w-0 flex-col gap-1">
      <h3 className="text-xs font-semibold text-muted uppercase">{title}</h3>
      <p className="font-semibold">{party.name ?? account("closedName")}</p>
      {party.address ? <p className="text-sm">{party.address}</p> : null}
      <p className="text-sm text-muted">{place}</p>
      {party.phone ? (
        <p className="text-sm">
          <span className="sr-only">{t("phone")} </span>
          <Ltr>{formatPhone(party.phone) || party.phone}</Ltr>
        </p>
      ) : null}
      {children}
    </section>
  );
}

/**
 * The parcels, whole beside the side column from 1280 px: the two weights share a cell, the attempts stand under the status, and the cells
 * of this table are tighter than the shared ones, with headers that may wrap. Below 600 px of its own width each parcel is a card.
 */
function ParcelsTable({ parcels }: { parcels: Parcel[] }) {
  const t = useTranslations("backoffice.orders.detail");
  const types = useTranslations("order.parcel.types");
  const statuses = useTranslations("parcels.status");
  const review = useTranslations("order.review.proofs");
  const orders = useTranslations("orders");
  const locale = useLocale() as Locale;
  const kg = (g: number | null) =>
    g === null ? (
      "–"
    ) : (
      <span className="whitespace-nowrap">
        <Ltr>{orders("detail.weightKg", { kg: formatKg(g, locale) })}</Ltr>
      </span>
    );
  // From 600 px only: a card keeps the shared padding. The variant also makes it win over that padding, in the headers too.
  const cell = "@[600px]:px-1.5 @[600px]:first:ps-3 @[600px]:last:pe-3";
  const head = `${cell} align-bottom whitespace-normal`;
  return (
    <Table label={t("parcelsCaption")} caption={t("parcelsCaption")} stacked>
      <THead>
        <Tr>
          <Th className={head}>{t("parcelColumns.code")}</Th>
          <Th className={head}>{t("parcelColumns.type")}</Th>
          <Th className={head}>{t("parcelColumns.weights")}</Th>
          <Th className={head}>{t("parcelColumns.status")}</Th>
          <Th className={head}>{t("parcelColumns.proof")}</Th>
          <Th alignEnd className={head}>
            {t("parcelColumns.cod")}
          </Th>
        </Tr>
      </THead>
      <TBody>
        {parcels.map((p) => (
          <Tr key={p.id}>
            <Td className={cell} label={t("parcelColumns.code")}>
              <span className="text-xs whitespace-nowrap">
                <Ltr mono>{p.barcode}</Ltr>
              </span>
            </Td>
            <Td className={cell} label={t("parcelColumns.type")}>
              {types(`${p.type}.name`)}
            </Td>
            <Td className={cell} label={t("parcelColumns.weights")}>
              <span className="flex flex-col gap-0.5 text-xs">
                <span>{t.rich("weightDeclared", { weight: () => kg(p.weight_declared_g) })}</span>
                <span className="text-muted">
                  {t.rich("weightMeasured", { weight: () => kg(p.weight_measured_g) })}
                </span>
              </span>
            </Td>
            <Td className={cell} label={t("parcelColumns.status")}>
              <span className="flex flex-col items-start gap-1 group-data-stacked/table:@max-[600px]:items-end">
                <Badge tone={p.status === "handed_over" ? "success" : "neutral"}>
                  {statuses(p.status)}
                </Badge>
                <span className="text-xs whitespace-nowrap text-muted">
                  {t.rich("attemptsCount", { n: () => <Ltr>{p.attempts}</Ltr> })}
                </span>
              </span>
            </Td>
            <Td className={cell} label={t("parcelColumns.proof")}>
              <span className="flex flex-col gap-0.5 text-start">
                <span className="text-xs text-muted">{review(PROOF_TEXT[p.proof_level])}</span>
                <span>
                  {p.proof_at
                    ? t.rich("proofCaptured", { date: () => <DateTime value={p.proof_at!} /> })
                    : t("proofNone")}
                </span>
              </span>
            </Td>
            <Td alignEnd className={`${cell} whitespace-nowrap`} label={t("parcelColumns.cod")}>
              {p.cod_millimes > 0 ? <Money millimes={p.cod_millimes} /> : "–"}
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}
