"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { isBackofficeRole } from "@fastgo/domain";
import { Alert, Button, Card, Dialog, KeyValue, Ltr, PageHeader } from "@fastgo/ui";
import { DateTime, Money, Month, Name } from "@/components/format";
import { Link, useRouter } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import {
  canIssueDrafts,
  fetchDraft,
  isMonthOver,
  issueSeenDraft,
  type DraftRefusal,
  type InvoiceDraftDetail,
} from "@/lib/invoice-drafts";
import type { InvoiceDetail } from "@/lib/invoices";
import { useSession } from "../session";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useStepWith } from "../use-step";
import { LinesCard } from "./lines-card";
import { MissingAmounts } from "./missing-amounts";
import { DraftStatusBadge } from "./shared";

/**
 * FIN-02 (R601 to R603, DR25): one monthly draft, what the accountant checks before issuing it. Issuing is offered to the accountant once the
 * month is over in Africa/Tunis; every other reader of invoices only reads. The API stays the authority.
 */
export function DraftDetailScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.invoices.drafts");
  const retry = useTranslations("backoffice.invoices")("retry");
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  const { answer, reload } = useRead((client) => fetchDraft(client, id), `draft-${id}`);
  // Held here: it outlives a new read of the draft (after "already issued"), and so does its key after a lost answer (R202).
  const step = useStepWith<InvoiceDetail, DraftRefusal>((refusal) => t(`errors.${refusal}`));
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const back = (
    <Link
      href={{ pathname: "/factures", query: { vue: "draft" } }}
      className="text-sm font-semibold text-orange-dark"
    >
      {t("back")}
    </Link>
  );
  const alert = step.error ? <Alert tone="error">{step.error}</Alert> : null;
  if (answer === null)
    return (
      <>
        {back}
        <Loading>{t("detailLoading")}</Loading>
      </>
    );
  if (answer.status === "notFound")
    return (
      <>
        {back}
        <PageHeader title={t("notFoundTitle")} />
        <Card>
          <p>{t("notFoundText")}</p>
        </Card>
      </>
    );
  if (answer.status !== "ok")
    return (
      <>
        {back}
        <ReadError message={t("detailError")} retry={retry} onRetry={reload} />
      </>
    );
  const draft = answer.item;
  const open = draft.status === "open";
  const monthOver = isMonthOver(draft.period, todayTunis());
  return (
    <>
      {back}
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-d3">
          <Name>{draft.company_name}</Name>
        </h1>
        <span className="text-muted">
          <Month value={draft.period} />
        </span>
        <DraftStatusBadge draft={draft} />
        {open && monthOver && role && canIssueDrafts(role) ? (
          <IssueDraft draft={draft} step={step} onStale={reload} />
        ) : null}
      </div>
      {alert}
      {open && !monthOver ? <Alert tone="info">{t("notOver")}</Alert> : null}
      {draft.invoice_id ? (
        <Alert tone="info">
          {t.rich("issuedNote", {
            link: (chunks: ReactNode) => (
              <Link href={`/factures/${draft.invoice_id}`} className="font-semibold underline">
                {chunks}
              </Link>
            ),
          })}
        </Alert>
      ) : null}
      <Card className="flex flex-col gap-3">
        <h2 className="text-h4">{t("summary")}</h2>
        <KeyValue
          items={[
            { term: t("columns.month"), value: <Month value={draft.period} /> },
            { term: t("orderCount"), value: <Ltr>{draft.order_count}</Ltr> },
            { term: t("updatedAt"), value: <DateTime value={draft.updated_at} /> },
          ]}
        />
      </Card>
      <LinesCard
        lines={draft.lines}
        net={draft.net_millimes}
        vat={draft.vat_millimes}
        stamp={draft.stamp_millimes}
        total={draft.total_millimes}
      />
    </>
  );
}

function IssueDraft({
  draft,
  step,
  onStale,
}: {
  draft: InvoiceDraftDetail;
  step: ReturnType<typeof useStepWith<InvoiceDetail, DraftRefusal>>;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.invoices.drafts");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  async function issue() {
    const invoice = await step.run(
      draft.id,
      (client, key) => issueSeenDraft(client, draft, key),
      (refusal) => {
        if (["alreadyIssued", "stale", "changed"].includes(refusal)) onStale();
      },
    );
    if (gone.current) return;
    if (invoice) router.push(`/factures/${invoice.id}`);
    else setOpen(false);
  }

  return (
    <>
      <Button
        className="ms-auto"
        onClick={() => {
          step.setError(null);
          setOpen(true);
        }}
      >
        {t("issue")}
      </Button>
      <Dialog
        open={open}
        onClose={() => {
          if (!step.busy) setOpen(false);
        }}
        locked={step.busy}
        title={t("issue")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus disabled={step.busy}>
              {t("cancel")}
            </Button>
            <Button onClick={() => void issue()} disabled={step.busy} aria-busy={step.busy}>
              {step.busy ? t("sending") : t("confirm")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-start">
          <p>
            {t.rich("issueText", {
              name: () => <Name>{draft.company_name}</Name>,
              month: () => <Month value={draft.period} />,
              amount: () => <Money millimes={draft.total_millimes} />,
            })}
          </p>
          <Alert tone="warning">
            <p>{t("warning")}</p>
            <MissingAmounts drafts={[draft]} />
          </Alert>
        </div>
      </Dialog>
    </>
  );
}
