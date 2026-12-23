"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Badge, Card, KeyValue, Ltr, type BadgeTone } from "@fastgo/ui";
import { DateTime, Money } from "@/components/money";
import {
  CLAIM_ATTACHMENT_MAX_BYTES,
  CLAIM_FLAT_CAP_MILLIMES,
  CLAIM_REPLY_DELAY_HOURS,
  CLAIM_REPORT_DELAY_HOURS,
} from "@fastgo/domain";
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
 * R801 (the report delay), R802 (the declared value, or the flat cap of the CGV) and R804 (the reply
 * time) as C07 shows them. The values come from constants.ts; no refund is computed.
 */
export function ClaimRules({ order }: { order: ClaimOrderInfo | null }) {
  const t = useTranslations("claims.rules");
  const declared = order?.declaredValueMillimes ?? null;
  return (
    <Card className="flex flex-col gap-3">
      <h3 className="text-h5">{t("title")}</h3>
      <p className="text-sm">{t("reportDelay", { hours: CLAIM_REPORT_DELAY_HOURS })}</p>
      {order && !order.declaredValueUnknown ? (
        <KeyValue
          items={[
            declared !== null
              ? { term: t("declaredValue"), value: <Money millimes={declared} /> }
              : { term: t("noDeclared"), value: <Money millimes={CLAIM_FLAT_CAP_MILLIMES} /> },
          ]}
        />
      ) : null}
      <p className="text-sm text-muted">{t("cap")}</p>
      <KeyValue
        items={[
          {
            term: t("replyTime"),
            value: t("replyWithin", { hours: CLAIM_REPLY_DELAY_HOURS }),
          },
        ]}
      />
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
