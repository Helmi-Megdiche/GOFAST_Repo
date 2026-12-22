"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  Button,
  Card,
  Dialog,
  Ltr,
  RadioCard,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  canDecidePickupFee,
  decidePickupFee,
  type FailedPickup,
  type FailedPickupsAnswer,
  type PickupFeeChoice,
  type PickupFeeRefusal,
} from "@/lib/incidents";
import { DateTime, Money } from "../format";
import { useRole } from "../orders/order-actions";
import { OrderStatusBadge } from "../orders/order-status";
import { Loading, ReadError } from "../orders/read-states";
import { useSession } from "../session";
import { PhotoDialog } from "./deliveries-tab";

// T43 R505 DR09 DR10: A09, the travel fees of the pickups a customer made impossible. Staff charge or waive each one, once.

export type FeeOutcome =
  "charged" | "waived" | PickupFeeRefusal | "forbidden" | "notFound" | "rejected";

export function PickupFeeNotice({ outcome }: { outcome: FeeOutcome }) {
  const t = useTranslations("backoffice.incidents.fees.outcome");
  // The list is read again and the row unmounts: the notice takes the focus.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => ref.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [outcome]);
  return (
    <div ref={ref} tabIndex={-1} className="mb-3">
      <Alert tone={outcome === "charged" || outcome === "waived" ? "success" : "warning"}>
        {t(outcome)}
      </Alert>
    </div>
  );
}

/** One decision, no choice preselected. One request per click; a cut keeps the step and the same button tries again. */
function DecideDialog({
  item,
  onClose,
  onDecided,
}: {
  item: FailedPickup;
  onClose: () => void;
  onDecided: (outcome: FeeOutcome) => void;
}) {
  const t = useTranslations("backoffice.incidents.fees.dialog");
  const { client, reload } = useSession();
  const [choice, setChoice] = useState<PickupFeeChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const submit = () => {
    if (busy || !choice) return;
    setBusy(true);
    setUnavailable(false);
    void decidePickupFee(client, item.id, choice).then((answer) => {
      setBusy(false);
      if (answer.status === "unauthorized") return reload();
      if (answer.status === "unavailable") return setUnavailable(true);
      onClose();
      if (answer.status === "ok") onDecided(choice === "charge" ? "charged" : "waived");
      else onDecided(answer.status === "refused" ? answer.reason : answer.status);
    });
  };
  return (
    <Dialog
      open
      onClose={onClose}
      locked={busy}
      title={t.rich("title", { code: () => <Ltr mono>{item.tracking_number}</Ltr> })}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={busy}>
            {t("keep")}
          </Button>
          <Button onClick={submit} disabled={busy || !choice} aria-busy={busy}>
            {busy ? t("busy") : t("submit")}
          </Button>
        </>
      }
    >
      <fieldset className="flex flex-col gap-2 border-0 p-0">
        <legend className="sr-only">{t("legend")}</legend>
        {(["charge", "waive"] as const).map((name) => (
          <RadioCard
            key={name}
            name="pickup-fee"
            value={name}
            checked={choice === name}
            disabled={busy}
            onChange={() => setChoice(name)}
            title={t(name)}
            description={t(`${name}Text`)}
            end={name === "charge" ? <Money millimes={item.fee_millimes} /> : undefined}
          />
        ))}
      </fieldset>
      <p className="mt-3 text-sm text-muted">{t("final")}</p>
      {unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}

/** The queue `fee=pending`, above the failed pickups. The pages already seen are kept by the screen (a stack of cursors). */
export function PickupFeesCard({
  answer,
  cursors,
  setCursors,
  reload,
  onDecided,
}: {
  answer: FailedPickupsAnswer | null;
  cursors: string[];
  setCursors: (next: string[]) => void;
  reload: () => void;
  onDecided: (outcome: FeeOutcome) => void;
}) {
  const t = useTranslations("backoffice.incidents.fees");
  const list = useTranslations("backoffice.orders.list");
  const reasons = useTranslations("backoffice.incidents.fees.reasons");
  const role = useRole();
  const [deciding, setDeciding] = useState<FailedPickup | null>(null);
  const [photo, setPhoto] = useState<FailedPickup | null>(null);
  const mayDecide = role !== null && canDecidePickupFee(role);
  const retry = () =>
    answer?.status === "rejected" && cursors.length > 0 ? setCursors([]) : reload();
  const paged = cursors.length > 0 || (answer?.status === "ok" && answer.nextCursor !== null);

  return (
    <Card
      as="section"
      flush
      aria-labelledby="fees-title"
      className="mb-6 flex min-w-0 flex-col border-s-4 border-s-orange"
    >
      <div className="flex flex-col gap-1 px-5 pt-5 pb-3">
        <h2 id="fees-title" className="text-h4">
          {t("title")}
        </h2>
        <p className="text-sm text-muted">{t("intro")}</p>
      </div>
      {answer === null ? (
        <div className="px-5 pb-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="px-5 pb-5">
          <ReadError message={t("error")} retry={list("retry")} onRetry={retry} />
        </div>
      ) : answer.items.length === 0 ? (
        <p className="border-t border-line px-5 py-4 text-sm text-muted">{t("empty")}</p>
      ) : (
        <div className="max-md:px-3 max-md:pb-3">
          <Table label={t("caption")} stacked>
            <THead>
              <Tr>
                <Th>{t("columns.order")}</Th>
                <Th>{list("columns.sender")}</Th>
                <Th>{t("columns.reason")}</Th>
                <Th>{t("columns.failed")}</Th>
                <Th alignEnd>{t("columns.amount")}</Th>
                {mayDecide ? <Th>{t("columns.action")}</Th> : null}
              </Tr>
            </THead>
            <TBody>
              {answer.items.map((item) => (
                <Tr key={item.id}>
                  <Td label={t("columns.order")}>
                    <span className="flex flex-col items-start gap-1">
                      <Link
                        href={`/commandes/${item.order_id}`}
                        aria-label={t("openLabel", { code: item.tracking_number })}
                        className="font-semibold text-orange-dark underline"
                      >
                        <Ltr mono>{item.tracking_number}</Ltr>
                      </Link>
                      <OrderStatusBadge status={item.order_status} />
                    </span>
                  </Td>
                  <Td label={list("columns.sender")}>
                    <bdi>{item.sender_name ?? "–"}</bdi>
                  </Td>
                  <Td label={t("columns.reason")}>
                    <span className="flex flex-col items-start gap-1 text-start">
                      <span>{reasons(item.failure.reason_code)}</span>
                      {item.failure.reason_note ? (
                        <span className="text-xs text-muted">
                          {t.rich("note", { note: () => <bdi>{item.failure.reason_note}</bdi> })}
                        </span>
                      ) : null}
                      {item.failure.photo_id ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => setPhoto(item)}
                          aria-label={t("photoLabel", { code: item.tracking_number })}
                        >
                          {t("photo")}
                        </Button>
                      ) : (
                        <span className="text-xs text-muted">{t("noPhoto")}</span>
                      )}
                    </span>
                  </Td>
                  <Td label={t("columns.failed")}>
                    <span className="flex flex-col gap-1">
                      <DateTime value={item.failure.at} />
                      <span className="text-xs text-muted">
                        {item.driver_name
                          ? t.rich("driver", { name: () => <bdi>{item.driver_name}</bdi> })
                          : t("noDriver")}
                      </span>
                    </span>
                  </Td>
                  <Td alignEnd label={t("columns.amount")}>
                    <span className="font-semibold">
                      <Money millimes={item.fee_millimes} />
                    </span>
                  </Td>
                  {mayDecide ? (
                    <Td label={t("columns.action")}>
                      <Button
                        size="sm"
                        onClick={() => setDeciding(item)}
                        aria-label={t("decideLabel", { code: item.tracking_number })}
                      >
                        {t("decide")}
                      </Button>
                    </Td>
                  ) : null}
                </Tr>
              ))}
            </TBody>
          </Table>
        </div>
      )}
      {answer?.status === "ok" && paged ? (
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
              {list("previous")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={answer.nextCursor === null}
              onClick={() => answer.nextCursor && setCursors([...cursors, answer.nextCursor])}
            >
              {list("next")}
            </Button>
          </nav>
        </div>
      ) : null}
      {photo?.failure.photo_id ? (
        <PhotoDialog
          photoId={photo.failure.photo_id}
          title={t.rich("photoTitle", { code: () => <Ltr mono>{photo.tracking_number}</Ltr> })}
          alt={t("photoAlt", { code: photo.tracking_number })}
          onClose={() => setPhoto(null)}
        />
      ) : null}
      {deciding ? (
        <DecideDialog item={deciding} onClose={() => setDeciding(null)} onDecided={onDecided} />
      ) : null}
    </Card>
  );
}
