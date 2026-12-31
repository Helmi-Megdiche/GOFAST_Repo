"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  Field,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import type { ParcelStatus } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import {
  canMoveParcel,
  fetchFailedDeliveries,
  retryParcel,
  returnParcel,
  returnProposed,
  returnReason,
  type FailedParcel,
  type ParcelMoveAnswer,
  type ParcelRefusal,
} from "@/lib/incidents";
import { DateTime } from "../format";
import { useRole } from "../orders/order-actions";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";

// T18 BO-09 R501 R502 DR09 DR10: A09, the failed deliveries tab. One request per click, the button busy while it runs. The server's
// message is never shown: every answer has a catalog text.

export type MoveOutcome =
  "retried" | "returned" | ParcelRefusal | "forbidden" | "notFound" | "rejected";
type Outcome = MoveOutcome;

/** What a move answered, as a notice key; null when the dialog stays open (a cut: the same button tries again). */
function outcomeOf(answer: ParcelMoveAnswer, done: "retried" | "returned"): Outcome | null {
  switch (answer.status) {
    case "ok":
      return done;
    case "refused":
      return answer.reason;
    case "unavailable":
    case "unauthorized":
      return null;
    default:
      return answer.status;
  }
}

function Notice({ outcome }: { outcome: Outcome }) {
  const t = useTranslations("backoffice.incidents.deliveries.outcome");
  // The list is read again and its rows unmount: the notice takes the focus.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => ref.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [outcome]);
  return (
    <div ref={ref} tabIndex={-1}>
      <Alert tone={outcome === "retried" || outcome === "returned" ? "success" : "warning"}>
        {t(outcome)}
      </Alert>
    </div>
  );
}

/** One request at a time. A 401 asks the session to read again; a cut keeps the dialog open. */
function useMove(
  send: () => Promise<ParcelMoveAnswer>,
  done: "retried" | "returned",
  onDone: (outcome: Outcome) => void,
) {
  const { reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const start = () => {
    if (busy) return;
    setBusy(true);
    setUnavailable(false);
    void send().then((answer) => {
      setBusy(false);
      if (answer.status === "unauthorized") return reload();
      const outcome = outcomeOf(answer, done);
      if (outcome === null) return setUnavailable(true);
      onDone(outcome);
    });
  };
  return { busy, unavailable, start };
}

type DialogProps = {
  parcel: Pick<FailedParcel, "parcel_id" | "barcode">;
  onClose: () => void;
  onDone: (outcome: Outcome) => void;
};

export function RetryDialog({ parcel, onClose, onDone }: DialogProps) {
  const t = useTranslations("backoffice.incidents.deliveries");
  const { client } = useSession();
  const move = useMove(
    () => retryParcel(client, parcel.parcel_id),
    "retried",
    (o) => {
      onClose();
      onDone(o);
    },
  );
  return (
    <Dialog
      open
      onClose={onClose}
      locked={move.busy}
      title={t.rich("retryDialog.title", { code: () => <Ltr mono>{parcel.barcode}</Ltr> })}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={move.busy}>
            {t("retryDialog.keep")}
          </Button>
          <Button onClick={move.start} disabled={move.busy} aria-busy={move.busy}>
            {move.busy ? t("retryDialog.busy") : t("retryDialog.submit")}
          </Button>
        </>
      }
    >
      <p>{t("retryDialog.text")}</p>
      {move.unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}

/**
 * R501: the return, with its reason. Shared with A08 (BOR6): `from` is the state seen there (a failed delivery by default), `note` a line
 * about the return fee.
 */
export function ReturnDialog({
  parcel,
  from,
  note,
  onClose,
  onDone,
}: DialogProps & { from?: ParcelStatus; note?: ReactNode }) {
  const t = useTranslations("backoffice.incidents.deliveries");
  const { client } = useSession();
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const move = useMove(
    () => returnParcel(client, parcel.parcel_id, reason, from),
    "returned",
    (o) => {
      onClose();
      onDone(o);
    },
  );
  const submit = () => {
    setTried(true);
    if (returnReason(reason) !== null) move.start();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      locked={move.busy}
      title={t.rich("returnDialog.title", { code: () => <Ltr mono>{parcel.barcode}</Ltr> })}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={move.busy}>
            {t("returnDialog.keep")}
          </Button>
          <Button variant="danger" onClick={submit} disabled={move.busy} aria-busy={move.busy}>
            {move.busy ? t("returnDialog.busy") : t("returnDialog.submit")}
          </Button>
        </>
      }
    >
      <p>{t("returnDialog.text")}</p>
      {note ? <p className="mt-2 font-semibold text-ink">{note}</p> : null}
      <div className="mt-3">
        <Field
          label={t("returnDialog.reason")}
          hint={t("returnDialog.reasonHint")}
          error={tried && returnReason(reason) === null ? t("returnDialog.required") : undefined}
          required
        >
          <Textarea
            value={reason}
            maxLength={500}
            disabled={move.busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </div>
      {move.unavailable ? (
        <Alert tone="error" className="mt-3">
          {t("unavailable")}
        </Alert>
      ) : null}
    </Dialog>
  );
}

/** The photo of a failure, a parcel's or a pickup's: the screen names it. */
export function PhotoDialog({
  photoId,
  title,
  alt,
  onClose,
}: {
  photoId: string;
  title: ReactNode;
  alt: string;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.incidents.deliveries");
  const [failed, setFailed] = useState(false);
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      actions={
        <Button type="submit" variant="ghost" autoFocus>
          {t("photoClose")}
        </Button>
      }
    >
      {/* Same origin: the session cookie goes with the request. */}
      {failed ? (
        <p role="alert" className="text-danger">
          {t("photoError")}
        </p>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={`/v1/photos/${photoId}`}
          alt={alt}
          onError={() => setFailed(true)}
          className="max-h-[60vh] w-full rounded-lg object-contain"
        />
      )}
    </Dialog>
  );
}

/** SUI-03, R503, T12: the window the recipient picked through the link, in Tunis time (the shared date helper), numbers left-to-right. */
function RecipientSlot({ slot }: { slot: NonNullable<FailedParcel["recipient_slot"]> }) {
  const t = useTranslations("backoffice.incidents.deliveries");
  const locale = useLocale() as Locale;
  return (
    <span className="mt-1 block text-xs font-semibold" data-testid="recipient-slot">
      {t.rich("recipientSlot", {
        date: () => formatDate(slot.start_at, locale, "date"),
        start: () => <Ltr>{formatDate(slot.start_at, locale, "time")}</Ltr>,
        end: () => <Ltr>{formatDate(slot.end_at, locale, "time")}</Ltr>,
      })}
    </span>
  );
}

/** The failed deliveries: reason, photo and tries of each parcel, then a new try or the return (R501). Pages seen are a stack of cursors. */
export function DeliveriesTab({ tabs }: { tabs: ReactNode }) {
  const t = useTranslations("backoffice.incidents.deliveries");
  const list = useTranslations("backoffice.orders.list");
  const reasons = useTranslations("parcels.failure");
  const parcels = useTranslations("backoffice.parcels");
  const nav = useTranslations("backoffice.nav.items");
  const role = useRole();
  const [cursors, setCursors] = useState<string[]>([]);
  const [retry, setRetry] = useState<FailedParcel | null>(null);
  const [giveBack, setGiveBack] = useState<FailedParcel | null>(null);
  const [photo, setPhoto] = useState<FailedParcel | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const cursor = cursors.at(-1);
  const { answer, reload } = useRead(
    (client) => fetchFailedDeliveries(client, cursor),
    `deliveries:${cursors.join(">")}`,
    ["parcel.status", "mission.status"],
  );
  const done = (next: Outcome) => {
    setOutcome(next);
    reload();
  };
  const again = () =>
    answer?.status === "rejected" && cursors.length > 0 ? setCursors([]) : reload();
  const mayMove = role !== null && canMoveParcel(role);

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader title={nav("incidents")} />
      {tabs}
      {outcome ? <Notice outcome={outcome} /> : null}
      <p className="mb-3 text-sm text-muted">{t("intro")}</p>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={list("retry")} onRetry={again} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t("empty")}</p>
          ) : (
            <Table label={t("caption")} caption={t("caption")} stacked>
              <THead>
                <Tr>
                  <Th>{t("columns.parcel")}</Th>
                  <Th>{t("columns.reason")}</Th>
                  <Th>{t("columns.declared")}</Th>
                  <Th>{t("columns.attempt")}</Th>
                  <Th>{t("columns.actions")}</Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((parcel) => {
                  const failure = parcel.last_failure;
                  const proposed = returnProposed(parcel);
                  // WA5: a driver who disappeared still has it: no new try and no return before it is back (the parcel page).
                  const away = parcel.next_action === "recover";
                  return (
                    <Tr key={parcel.parcel_id}>
                      <Td label={t("columns.parcel")}>
                        <Link
                          href={`/commandes/${parcel.order_id}`}
                          aria-label={t("openLabel", { code: parcel.barcode })}
                          className="font-semibold whitespace-nowrap text-orange-dark underline"
                        >
                          <Ltr mono>{parcel.barcode}</Ltr>
                        </Link>
                      </Td>
                      <Td label={t("columns.reason")}>
                        {failure ? (
                          <>
                            {reasons(failure.reason_code)}
                            {failure.reason_note ? (
                              <span className="block text-xs text-muted">
                                {failure.reason_note === "recipientNoAnswer"
                                  ? t("noteRecipientNoAnswer")
                                  : t("note", { note: failure.reason_note })}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          t("noFailure")
                        )}
                        {parcel.recipient_slot ? (
                          <RecipientSlot slot={parcel.recipient_slot} />
                        ) : null}
                      </Td>
                      <Td label={t("columns.declared")}>
                        {failure ? <DateTime value={failure.at} /> : "–"}
                      </Td>
                      <Td label={t("columns.attempt")}>
                        {/* One piece in the card of a phone, where each child of the cell is pushed apart. */}
                        <span className="whitespace-nowrap">
                          {t.rich("attempt", {
                            count: parcel.attempts,
                            max: parcel.attempts_max,
                            n: (chunks) => <Ltr>{chunks}</Ltr>,
                          })}
                        </span>
                      </Td>
                      <Td label={t("columns.actions")}>
                        <span className="flex flex-wrap items-center gap-2">
                          {failure?.photo_id ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => setPhoto(parcel)}
                              aria-label={t("photoLabel", { code: parcel.barcode })}
                            >
                              {t("photo")}
                            </Button>
                          ) : (
                            <span className="text-xs text-muted">{t("noPhoto")}</span>
                          )}
                          {away ? <Badge tone="danger">{parcels("next.recover")}</Badge> : null}
                          {proposed && !away ? <Badge tone="warning">{t("proposed")}</Badge> : null}
                          {mayMove && !proposed && !away ? (
                            <Button
                              size="sm"
                              onClick={() => setRetry(parcel)}
                              aria-label={t("retryLabel", { code: parcel.barcode })}
                            >
                              {t("retry")}
                            </Button>
                          ) : null}
                          {mayMove && !away ? (
                            <Button
                              size="sm"
                              variant={proposed ? "primary" : "secondary"}
                              onClick={() => setGiveBack(parcel)}
                              aria-label={t("returnLabel", { code: parcel.barcode })}
                            >
                              {t("return")}
                            </Button>
                          ) : null}
                        </span>
                      </Td>
                    </Tr>
                  );
                })}
              </TBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
            <p className="text-sm text-muted">
              {parcels("list.summary", { count: answer.items.length, page: cursors.length + 1 })}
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
      {photo?.last_failure?.photo_id ? (
        <PhotoDialog
          photoId={photo.last_failure.photo_id}
          title={t.rich("photoTitle", { code: () => <Ltr mono>{photo.barcode}</Ltr> })}
          alt={t("photoAlt", { code: photo.barcode })}
          onClose={() => setPhoto(null)}
        />
      ) : null}
      {retry ? <RetryDialog parcel={retry} onClose={() => setRetry(null)} onDone={done} /> : null}
      {giveBack ? (
        <ReturnDialog parcel={giveBack} onClose={() => setGiveBack(null)} onDone={done} />
      ) : null}
    </>
  );
}
