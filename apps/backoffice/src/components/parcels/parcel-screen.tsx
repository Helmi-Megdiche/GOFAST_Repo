"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge, Button, Card, KeyValue, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canReadClaims } from "@/lib/claims";
import {
  canPrintLabels,
  canValidateDelivery,
  fetchParcel,
  isLabelPrintable,
  labelsHref,
  parcelActions,
  type ParcelDetail,
} from "@/lib/parcels";
import { LabelPrint } from "../label-print";
import { DateTime, ltrNumber } from "../format";
import { PhotoDialog } from "../incidents/deliveries-tab";
import { useRole } from "../orders/order-actions";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { AgentValidationCard } from "./agent-validation-card";
import { Deadline } from "./parcels-screen";
import { LossCard, MovesCard, NextActionCard, WeightCard } from "./parcel-cards";
import { Notice, STATUS_TONES, type OfferKeys, type ParcelOutcome } from "./shared";

/** BO-08 (DR09 to DR11): one parcel, what happened to it and what can be done. Read again on live events and after each action. */
export function ParcelScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.parcels.detail");
  const list = useTranslations("backoffice.orders.list");
  const role = useRole();
  const { state } = useSession();
  const userId = state.phase === "ready" && state.me ? state.me.user_id : "";
  const [notice, setNotice] = useState<{ outcome: ParcelOutcome } | null>(null);
  const [keys] = useState<OfferKeys>(() => new Map());
  const { answer, reload, refresh } = useRead(
    async (client) => ({ ...(await fetchParcel(client, id)), at: Date.now() }),
    `parcel:${id}`,
    ["parcel.status", "mission.status", "alert.created"],
  );
  // After any answer the parcel is read again: it may have moved.
  const done = (outcome: ParcelOutcome) => {
    setNotice({ outcome });
    if (outcome !== "unavailable") reload();
  };

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const back = (
    <Link href="/colis" className="self-start text-sm font-semibold text-orange-dark underline">
      {t("back")}
    </Link>
  );
  return (
    <>
      {back}
      {answer?.status === "ok" ? <Header parcel={answer.parcel} /> : null}
      {notice ? <Notice notice={notice} /> : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status === "notFound" ? (
        <Card>{t("notFound")}</Card>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={list("retry")} onRetry={reload} />
      ) : role ? (
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            <AgentValidationCard
              parcel={answer.parcel}
              mayValidate={canValidateDelivery(role)}
              onDone={done}
              onUnavailable={refresh}
            />
            <NextActionCard
              parcel={answer.parcel}
              actions={parcelActions(answer.parcel, role, userId)}
              mayOpenClaim={canReadClaims(role)}
              keys={keys}
              onDone={done}
            />
            <InfoCard
              parcel={answer.parcel}
              now={answer.at}
              mayPrint={canPrintLabels(role) && isLabelPrintable(answer.parcel)}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <WeightCard
              parcel={answer.parcel}
              editable={parcelActions(answer.parcel, role, userId).weigh}
              onDone={done}
            />
            <LossCard
              parcel={answer.parcel}
              actions={parcelActions(answer.parcel, role, userId)}
              onDone={done}
            />
            <MovesCard moves={answer.parcel.moves} />
          </div>
        </div>
      ) : null}
    </>
  );
}

function Header({ parcel }: { parcel: ParcelDetail }) {
  const status = useTranslations("parcels.status");
  return (
    <div className="flex flex-wrap items-center gap-3">
      <h1 className="text-d3 break-all">
        <Ltr mono>{parcel.barcode}</Ltr>
      </h1>
      <Badge tone={STATUS_TONES[parcel.status]}>{status(parcel.status)}</Badge>
    </div>
  );
}

function InfoCard({
  parcel,
  now,
  mayPrint,
}: {
  parcel: ParcelDetail;
  now: number;
  mayPrint: boolean;
}) {
  const locale = useLocale() as Locale;
  const t = useTranslations("backoffice.parcels.detail");
  const reasons = useTranslations("parcels.failure");
  const [photo, setPhoto] = useState(false);
  const failure = parcel.last_failure;
  const slot = parcel.recipient_slot;
  const items = [
    {
      term: t("order"),
      value: (
        <Link href={`/commandes/${parcel.order_id}`} className="text-orange-dark underline">
          <Ltr mono>{parcel.tracking_number}</Ltr>
        </Link>
      ),
    },
    { term: t("sender"), value: <bdi>{parcel.sender_name ?? "–"}</bdi> },
    { term: t("recipient"), value: <bdi>{parcel.recipient_name ?? "–"}</bdi> },
    {
      term: t("position"),
      value: t.rich("positionValue", {
        position: parcel.position,
        count: parcel.parcel_count,
        n: ltrNumber,
      }),
    },
    {
      term: t("attempts"),
      value: <AttemptsValue attempts={parcel.attempts} max={parcel.attempts_max} />,
    },
    {
      term: t("failure"),
      value: failure ? (
        <span className="flex flex-col items-end gap-0.5">
          <span>{reasons(failure.reason_code)}</span>
          {failure.reason_note ? (
            <span className="text-xs font-normal text-muted">
              {failure.reason_note === "recipientNoAnswer"
                ? t("noteRecipientNoAnswer")
                : t("note", { note: failure.reason_note })}
            </span>
          ) : null}
          <span className="text-xs font-normal text-muted">
            <DateTime value={failure.at} />
          </span>
        </span>
      ) : parcel.recover_from ? (
        "–"
      ) : (
        t("noFailure")
      ),
    },
    ...(slot
      ? [
          {
            term: t("slot"),
            value: t.rich("slotValue", {
              date: () => <DateTime value={slot.start_at} style="date" />,
              start: () => <DateTime value={slot.start_at} style="time" />,
              end: () => <DateTime value={slot.end_at} style="time" />,
            }),
          },
        ]
      : []),
    { term: t("deadline"), value: <Deadline at={parcel.deadline_at} now={now} /> },
  ];
  return (
    <Card as="section" aria-labelledby="parcel-info" className="flex flex-col gap-3">
      <h2 id="parcel-info" className="text-h4">
        {t("info")}
      </h2>
      <KeyValue items={items} />
      {mayPrint || failure?.photo_id ? (
        <div className="flex flex-wrap items-start gap-2">
          {failure?.photo_id ? (
            <Button size="sm" variant="secondary" onClick={() => setPhoto(true)}>
              {t("photo")}
            </Button>
          ) : null}
          {mayPrint ? (
            <LabelPrint>
              {(format) => (
                <Button
                  as="a"
                  size="sm"
                  variant="secondary"
                  href={labelsHref(parcel.order_id, locale, format, parcel.parcel_id)}
                  download
                  aria-label={t("printLabelOf", { code: parcel.barcode })}
                >
                  {t("printLabel")}
                </Button>
              )}
            </LabelPrint>
          ) : null}
        </div>
      ) : null}
      {photo && failure?.photo_id ? (
        <PhotoDialog
          photoId={failure.photo_id}
          title={t.rich("photoTitle", { code: () => <Ltr mono>{parcel.barcode}</Ltr> })}
          alt={t("photoAlt", { code: parcel.barcode })}
          onClose={() => setPhoto(false)}
        />
      ) : null}
    </Card>
  );
}

function AttemptsValue({ attempts, max }: { attempts: number; max: number }) {
  const t = useTranslations("backoffice.parcels");
  return t.rich("attempts", { count: attempts, max, n: ltrNumber });
}
