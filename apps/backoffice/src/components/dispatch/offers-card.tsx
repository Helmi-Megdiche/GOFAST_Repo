"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Badge, Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { fetchOffers, type DispatchOffer } from "@/lib/parcels";
import { DateTime } from "../format";
import { RemoveOfferDialog, type OfferKeys, type ParcelOutcome } from "../parcels/shared";
import { ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { AutoChoicesDialog } from "./auto-choices";

/**
 * A06, DR07 DR08 (#443): the offers no driver has answered, oldest first, each one that can be taken back. Nothing to show, no card. It
 * fails alone: the queue stays.
 */
export function OffersCard({
  round,
  canRemove,
  onOutcome,
}: {
  /** Changes when the screen reads everything again. */
  round: number;
  canRemove: boolean;
  onOutcome: (outcome: ParcelOutcome) => void;
}) {
  const t = useTranslations("backoffice.dispatch.offers");
  const dispatch = useTranslations("backoffice.dispatch");
  const [cursors, setCursors] = useState<string[]>([]);
  const [remove, setRemove] = useState<DispatchOffer | null>(null);
  // BO-15: the offer whose automatic choice is open.
  const [choice, setChoice] = useState<DispatchOffer | null>(null);
  const [keys] = useState<OfferKeys>(() => new Map());
  const cursor = cursors.at(-1);
  const { answer, reload } = useRead(
    (client) => fetchOffers(client, cursor),
    `offers:${round}:${cursors.join(">")}`,
    ["mission.status", "order.status"],
  );
  const done = (outcome: ParcelOutcome) => {
    setCursors([]);
    reload();
    onOutcome(outcome);
  };
  const dialog = remove ? (
    <RemoveOfferDialog
      missionId={remove.mission_id}
      trackingNumber={remove.tracking_number}
      keys={keys}
      onClose={() => setRemove(null)}
      onDone={done}
    />
  ) : null;

  const content = () => {
    if (answer === null || answer.status === "forbidden") return null;
    if (answer.status !== "ok")
      return <ReadError message={t("error")} retry={dispatch("retry")} onRetry={reload} />;
    if (answer.items.length === 0 && cursors.length === 0) return null;
    return (
      <Card as="section" flush aria-labelledby="dispatch-offers" className="flex flex-col">
        <h2 id="dispatch-offers" className="px-5 py-3 text-h4">
          {t("title")}
        </h2>
        <Table label={t("title")} caption={t("title")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.code")}</Th>
              <Th>{t("columns.kind")}</Th>
              <Th>{t("columns.driver")}</Th>
              <Th>{t("columns.since")}</Th>
              <Th>{t("columns.until")}</Th>
              {canRemove ? <Th>{t("columns.action")}</Th> : null}
            </Tr>
          </THead>
          <TBody>
            {answer.items.map((offer) => (
              <Tr key={offer.mission_id}>
                <Td label={t("columns.code")}>
                  <Ltr mono>{offer.tracking_number}</Ltr>
                </Td>
                <Td label={t("columns.kind")}>
                  <span className="flex flex-wrap items-center gap-1.5 group-data-stacked/table:@max-[600px]:justify-end">
                    <Badge tone={offer.kind === "delivery" ? "info" : "neutral"}>
                      {t(offer.kind)}
                    </Badge>
                    {offer.automatic ? <Badge tone="orange">{t("automatic")}</Badge> : null}
                  </span>
                </Td>
                <Td label={t("columns.driver")}>
                  <bdi>{offer.driver_name ?? "–"}</bdi>
                </Td>
                <Td label={t("columns.since")}>
                  <DateTime value={offer.offered_at} />
                </Td>
                <Td label={t("columns.until")}>
                  {offer.expires_at ? <DateTime value={offer.expires_at} /> : t("noEnd")}
                </Td>
                {canRemove ? (
                  <Td label={t("columns.action")}>
                    <span className="flex flex-wrap items-center gap-1.5 group-data-stacked/table:@max-[600px]:justify-end">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setRemove(offer)}
                        aria-label={t("removeLabel", { code: offer.tracking_number })}
                      >
                        {t("remove")}
                      </Button>
                      {offer.automatic ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t("seeChoiceAria", { code: offer.tracking_number })}
                          onClick={() => setChoice(offer)}
                        >
                          {t("seeChoice")}
                        </Button>
                      ) : null}
                    </span>
                  </Td>
                ) : null}
              </Tr>
            ))}
          </TBody>
        </Table>
        {cursors.length > 0 || answer.nextCursor !== null ? (
          <nav
            aria-label={t("pagination")}
            className="flex justify-end gap-2 border-t border-line px-5 py-3"
          >
            <Button
              size="sm"
              variant="secondary"
              disabled={cursors.length === 0}
              onClick={() => setCursors((c) => c.slice(0, -1))}
            >
              {t("previous")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={answer.nextCursor === null}
              onClick={() => answer.nextCursor && setCursors((c) => [...c, answer.nextCursor!])}
            >
              {t("next")}
            </Button>
          </nav>
        ) : null}
      </Card>
    );
  };
  // The confirm step keeps its place whatever the list becomes, so a read under it never restarts it.
  return (
    <>
      {content()}
      {dialog}
      {choice ? (
        <AutoChoicesDialog
          orderId={choice.order_id}
          code={choice.tracking_number}
          onClose={() => setChoice(null)}
        />
      ) : null}
    </>
  );
}
