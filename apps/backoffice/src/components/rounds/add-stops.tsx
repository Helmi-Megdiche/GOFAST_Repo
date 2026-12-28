"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Ltr } from "@fastgo/ui";
import { fetchQueue, type QueueItem } from "@/lib/dispatch";
import { fetchMap, fetchZones } from "@/lib/dispatch-map";
import {
  fromQueueItem,
  fromRide,
  STOPS_MAX,
  stopKey,
  type EditorStop,
  type Round,
} from "@/lib/rounds";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";

/**
 * A07: what can join a round. The waiting orders of the dispatch queue (those in another round left out) and, when the round has a
 * driver, the rides that driver already has.
 */
export function AddStops({
  round,
  listed,
  onAdd,
}: {
  round: Round | null;
  listed: ReadonlySet<string>;
  onAdd: (stop: EditorStop) => void;
}) {
  const t = useTranslations("backoffice.rounds.editor");
  const retry = useTranslations("backoffice.rounds");
  const { client } = useSession();
  const first = useRead((c) => fetchQueue(c, {}), "round-queue");
  // Without the zones an order has no point: the suggestion then only uses the windows.
  const zones = useRead((c) => fetchZones(c), "round-zones");
  const driverId = round?.driver?.driver_id ?? null;
  const map = useRead(
    async (c) => (driverId ? fetchMap(c) : ({ status: "unavailable" } as const)),
    `round-rides:${driverId}`,
  );
  const [more, setMore] = useState<{ items: QueueItem[]; next: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const page = first.answer?.status === "ok" ? first.answer.queue : null;
  const next = more ? more.next : (page?.next_cursor ?? null);

  const loadMore = async () => {
    if (!next || loading) return;
    setLoading(true);
    setFailed(false);
    const answer = await fetchQueue(client, { cursor: next });
    setLoading(false);
    if (answer.status !== "ok") {
      setFailed(true);
      return;
    }
    setMore((m) => ({
      items: [...(m?.items ?? []), ...answer.queue.items],
      next: answer.queue.next_cursor,
    }));
  };

  const known = zones.answer?.status === "ok" ? zones.answer.zones : [];
  const items = [...(page?.items ?? []), ...(more?.items ?? [])];
  // A06: the driver of the pickup who still has the parcels.
  const holders = new Map(
    items.flatMap((item) => (item.held_by ? [[stopKey(item), item.held_by.name] as const] : [])),
  );
  const waiting = items
    .filter((item) => !item.round || item.round.id === round?.id)
    .filter((item) => !listed.has(stopKey(item)))
    .map((item) => fromQueueItem(item, known));
  const rides =
    map.answer?.status === "ok"
      ? map.answer.map.rides
          .filter((ride) => ride.driver_id === driverId)
          .map(fromRide)
          .filter((stop) => !listed.has(stopKey(stop)))
      : [];
  const full = listed.size >= STOPS_MAX;

  return (
    <Card as="section" aria-labelledby="round-add" className="flex flex-col gap-3">
      <h3 id="round-add" className="text-h4">
        {t("add")}
      </h3>
      {full ? <p className="text-sm font-medium">{t("full")}</p> : null}
      {driverId && map.answer && map.answer.status !== "ok" ? (
        <ReadError message={t("ridesError")} retry={retry("retry")} onRetry={map.reload} />
      ) : null}
      {rides.length > 0 ? (
        <>
          <h4 className="text-sm font-semibold">{t("rides")}</h4>
          <Choices stops={rides} disabled={full} onAdd={onAdd} />
        </>
      ) : null}
      <h4 className="text-sm font-semibold">{t("waiting")}</h4>
      {first.answer === null || zones.answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !page ? (
        <ReadError message={t("queueError")} retry={retry("retry")} onRetry={first.reload} />
      ) : waiting.length === 0 && !next ? (
        <p className="text-sm text-muted">{t("noneWaiting")}</p>
      ) : (
        <Choices stops={waiting} holders={holders} disabled={full} onAdd={onAdd} />
      )}
      {failed ? <Alert tone="error">{t("queueError")}</Alert> : null}
      {next ? (
        <Button variant="secondary" disabled={loading} onClick={() => void loadMore()}>
          {t("more")}
        </Button>
      ) : null}
    </Card>
  );
}

function Choices({
  stops,
  holders,
  disabled,
  onAdd,
}: {
  stops: EditorStop[];
  holders?: ReadonlyMap<string, string>;
  disabled: boolean;
  onAdd: (stop: EditorStop) => void;
}) {
  const t = useTranslations("backoffice.rounds.editor");
  const queue = useTranslations("backoffice.dispatch.queue");
  return (
    <ul className="flex flex-col divide-y divide-line">
      {stops.map((stop) => (
        <li key={stopKey(stop)} className="flex items-center justify-between gap-3 py-2">
          <div className="flex min-w-0 flex-col text-sm">
            <bdi>{stop.zone}</bdi>
            <span className="text-muted">
              {t.rich(stop.leg === "pickup" ? "legPickup" : "legDelivery", {
                code: () => <Ltr mono>{stop.tracking_number}</Ltr>,
              })}
            </span>
            {holders?.has(stopKey(stop)) ? (
              <Badge tone="info" className="self-start whitespace-normal!">
                {queue("heldBy", { name: `\u2068${holders.get(stopKey(stop))}\u2069` })}
              </Badge>
            ) : null}
          </div>
          <Button
            variant="secondary"
            disabled={disabled}
            aria-label={t("addAria", { code: stop.tracking_number })}
            onClick={() => onAdd(stop)}
          >
            {t("addButton")}
          </Button>
        </li>
      ))}
    </ul>
  );
}
