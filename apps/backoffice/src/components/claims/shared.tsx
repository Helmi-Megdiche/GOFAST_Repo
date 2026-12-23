"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_REPORT_DELAY_HOURS, isClaimCategory } from "@fastgo/domain";
import { Badge, Card, type BadgeTone } from "@fastgo/ui";
import type { ClaimRefusal, Priority, Ticket } from "@/lib/claims";
import { useStepWith } from "../use-step";

/** `useStep` with the refusals of the claim screens. */
export function useClaimStep<T>() {
  const t = useTranslations("backoffice.claims.errors");
  // `hours` is read by the late refusal of R801 only.
  return useStepWith<T, ClaimRefusal>((refusal) =>
    t(refusal, { hours: String(CLAIM_REPORT_DELAY_HOURS) }),
  );
}

/** The label of a category; an unknown one (GOFAST's list is still open) is shown as the API gives it. */
export function useCategoryLabel() {
  const t = useTranslations("claims.category");
  const claims = useTranslations("backoffice.claims");
  return (category: string): string =>
    category === "contact"
      ? claims("contactCategory")
      : isClaimCategory(category)
        ? t(category)
        : category;
}

const PRIORITY_TONE: Record<Priority, BadgeTone> = {
  critical: "danger",
  high: "warning",
  normal: "neutral",
};
export function PriorityBadge({ priority }: { priority: Priority }) {
  const t = useTranslations("backoffice.claims.priority");
  return <Badge tone={PRIORITY_TONE[priority]}>{t(priority)}</Badge>;
}

const STATE_TONE: Record<Ticket["state"], BadgeTone> = {
  open: "info",
  to_complete: "warning",
  resolved: "success",
  archived: "neutral",
};
export function StateBadge({ state }: { state: Ticket["state"] }) {
  const t = useTranslations("backoffice.claims.state");
  return (
    <span data-state={state}>
      <Badge tone={STATE_TONE[state]}>{t(state)}</Badge>
    </span>
  );
}

/** A card of the side column, a region named by its title. */
export function SideCard({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <Card className="flex flex-col gap-3">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {children}
      </Card>
    </section>
  );
}

/** The clock the answers due are counted from, read again every minute. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
