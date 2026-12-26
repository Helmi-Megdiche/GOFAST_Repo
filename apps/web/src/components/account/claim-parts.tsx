"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Badge, Card, KeyValue, Ltr, type BadgeTone } from "@fastgo/ui";
import { DateTime, Money } from "@/components/money";
import { CLAIM_ATTACHMENT_MAX_BYTES } from "@fastgo/domain";
import type { AttachmentMeta } from "@/lib/data/claim-model";
import type { ClaimOrderInfo, ClaimState } from "@/lib/data/claims";
import { createRequestKeys } from "@/lib/data/request-keys";

const STATE_LOOK: Record<ClaimState, BadgeTone> = {
  open: "info",
  toComplete: "warning",
  resolved: "success",
  archived: "neutral",
};

/** The state of a claim as a badge, with the mockup's names (H13) and "Archivée" (R804). */
export function ClaimStateBadge({ state }: { state: ClaimState }) {
  const t = useTranslations("claims.state");
  return <Badge tone={STATE_LOOK[state]}>{t(state)}</Badge>;
}

const MB = 1024 * 1024;
export const ATTACHMENT_MAX_MB = CLAIM_ATTACHMENT_MAX_BYTES / MB;

/**
 * Gives an Idempotency-Key per attempt (ADR-6), called from the submit handler: the same request sent
 * again after a lost answer or a cut reuses its key, so the claim or message is saved once; a changed
 * request gets a new key. `forget` is called after a success: the same text sent later is a new request.
 */
export function useRequestKey() {
  const [keys] = useState(() => createRequestKeys());
  return keys;
}

/**
 * The files of a send whose answer was lost: the claim or the reply may be saved with them. When a
 * later send is told they are gone, `wasSent` is true once, so the person checks before sending the
 * message a second time.
 */
export function useLostSend() {
  const ids = useRef(new Set<string>());
  return {
    lost(files: readonly AttachmentMeta[]) {
      for (const file of files) ids.current.add(file.id);
    },
    wasSent(files: readonly AttachmentMeta[]) {
      const sent = files.some((file) => ids.current.has(file.id));
      if (sent) ids.current.clear();
      return sent;
    },
  };
}

/**
 * R801 (the report delay), R802 (the declared value, or the flat amount) and R804 (the reply time) as C07 shows them. The times are
 * the claim's own; null where not known (the report delay is then said with no number, the reply time left out). No refund is computed.
 */
export function ClaimRules({
  order,
  reportDelayHours,
  answerHours,
}: {
  order: ClaimOrderInfo | null;
  reportDelayHours: number | null;
  answerHours: number | null;
}) {
  const t = useTranslations("claims.rules");
  const declared = order?.declaredValueMillimes ?? null;
  const flatCap = order?.flatCapMillimes;
  const cap =
    !order || order.declaredValueUnknown
      ? null
      : declared !== null
        ? { term: t("declaredValue"), value: <Money millimes={declared} /> }
        : flatCap !== undefined
          ? { term: t("noDeclared"), value: <Money millimes={flatCap} /> }
          : null;
  return (
    <Card className="flex flex-col gap-3">
      <h3 className="text-h5">{t("title")}</h3>
      <p className="text-sm">
        {reportDelayHours === null
          ? t("reportDelayPlain")
          : t("reportDelay", { hours: reportDelayHours })}
      </p>
      {cap ? <KeyValue items={[cap]} /> : null}
      <p className="text-sm text-muted">{t("cap")}</p>
      {answerHours === null ? null : (
        <KeyValue
          items={[{ term: t("replyTime"), value: t("replyWithin", { hours: answerHours }) }]}
        />
      )}
    </Card>
  );
}

/** "Commande liée" block of C07 (order, delivery date). */
export function LinkedOrder({ order }: { order: ClaimOrderInfo }) {
  const t = useTranslations("claims.detail");
  return (
    <KeyValue
      items={[
        { term: t("linkedOrder"), value: <Ltr mono>{order.code}</Ltr> },
        ...(order.deliveredAt
          ? [{ term: t("deliveredOn"), value: <DateTime value={order.deliveredAt} style="date" /> }]
          : []),
      ]}
    />
  );
}
