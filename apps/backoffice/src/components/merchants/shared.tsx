"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import { Badge, Card, Chip, Ltr } from "@fastgo/ui";
import type { CodPayout } from "@/lib/cod";
import type { ContractStatus, MerchantRefusal } from "@/lib/merchants";
import { useSession } from "../session";
import { useStepWith } from "../use-step";

/** The back-office role of the person signed in (the guard only shows these screens to one). */
export function useRole(): BackofficeRole | null {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return isBackofficeRole(role) ? role : null;
}

/** `useStep` with the refusals of the contracts and the COD payouts. */
export function useMerchantStep<T>() {
  const t = useTranslations("backoffice.merchantErrors");
  return useStepWith<T, MerchantRefusal>((refusal) => t(refusal));
}

export function ViewChips<V extends string>({
  label,
  views,
  current,
  text,
  onPick,
  inLine = false,
}: {
  label: string;
  views: readonly V[];
  current: V;
  text: (view: V) => ReactNode;
  onPick: (view: V) => void;
  /** Inside a FilterLine: the chips are tighter and wrap one by one with the other controls. */
  inLine?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className={inLine ? "contents" : "flex flex-wrap gap-2"}>
      {views.map((view) => (
        <Chip
          key={view}
          className={inLine ? "px-2!" : undefined}
          aria-pressed={current === view}
          onClick={() => onPick(view)}
        >
          {text(view)}
        </Chip>
      ))}
    </div>
  );
}

const CONTRACT_TONE = { draft: "warning", approved: "success", ended: "neutral" } as const;
export function ContractStatusBadge({ status }: { status: ContractStatus }) {
  const t = useTranslations("backoffice.contracts.status");
  return <Badge tone={CONTRACT_TONE[status]}>{t(status)}</Badge>;
}

const PAYOUT_TONE = { prepared: "warning", transferred: "success", offset: "danger" } as const;
export function PayoutStatusBadge({
  payout,
}: {
  payout: Pick<CodPayout, "status" | "transfer_reference">;
}) {
  const t = useTranslations("backoffice.payouts.status");
  return (
    <Badge tone={PAYOUT_TONE[payout.status]} className="whitespace-normal!">
      {payout.status === "transferred" ? (
        <span>{t.rich("transferred", { ref: () => <Ltr>{payout.transfer_reference}</Ltr> })}</span>
      ) : (
        t(payout.status)
      )}
    </Badge>
  );
}

/** An empty cell takes no line in a stacked table (on a phone). */
export const HIDE_EMPTY = "group-data-stacked/table:@max-cards:empty:hidden";

export const LINK = "font-semibold text-orange-dark underline";

/** A card of a customer record: its title, what can be done beside it, and a list to its edges. */
export function SectionCard({
  id,
  title,
  actions,
  children,
}: {
  id: string;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 pb-3">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {actions}
      </div>
      {children}
    </Card>
  );
}
