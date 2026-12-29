"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, KeyValue, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import {
  approvePromoCode,
  canApprovePromo,
  canPreparePromo,
  canStopPromo,
  fetchPromoCodes,
  stopPromoCode,
  type PromoCode,
} from "@/lib/promo-codes";
import { ConfirmDialog } from "../confirm-dialog";
import { DateTime, Money, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { useRole } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { NewPromoCode } from "./new-promo-code";
import { Discount, Period, PromoStateBadge, Uses, costOf, usePromoStep } from "./promo-shared";
import { useForbidden } from "./use-forbidden";

type Ask = { step: "approve" | "stop"; code: PromoCode };

/** A25 "Codes promo" (CMD-10, R204): every code, newest first, with the steps each role may take. */
export function PromoCodesTab({ onForbidden }: { onForbidden: () => void }) {
  const t = useTranslations("backoffice.pricing.promos");
  const p = useTranslations("backoffice.pricing");
  const role = useRole();
  const [version, setVersion] = useState(0);
  const { answer, reload } = useRead((client) => fetchPromoCodes(client), `promos:${version}`);
  useForbidden(answer, onForbidden);
  const [notice, setNotice] = useState<string | null>(null);
  const [asked, setAsked] = useState<Ask | null>(null);
  if (!role) return null;

  const changed = (message: string | null) => {
    setNotice(message);
    setVersion((n) => n + 1);
  };
  return (
    <div className="flex flex-col gap-3">
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <Card as="section" flush aria-labelledby="promos-title" className="flex min-w-0 flex-col">
        <div className="flex flex-col gap-2 px-5 pt-5 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="promos-title" className="text-h4">
              {t("title")}
            </h2>
            {canPreparePromo(role) ? (
              <NewPromoCode
                onDone={() => changed(t("created"))}
                onOpen={() => setNotice(null)}
                onStale={() => changed(null)}
              />
            ) : null}
          </div>
          <p className="text-sm text-muted">{t("applies")}</p>
          <p className="text-sm text-muted">{t("noContract")}</p>
        </div>
        {answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={p("retry")} onRetry={reload} />
          </div>
        ) : (
          <PromoTable
            answer={answer}
            onAsk={(next) => {
              setNotice(null);
              setAsked(next);
            }}
          />
        )}
      </Card>
      <StepDialog
        asked={asked}
        onClose={(done, stale) => {
          const step = asked?.step;
          setAsked(null);
          if (done) changed(t(step === "approve" ? "approved" : "stopped"));
          else if (stale) changed(null);
        }}
      />
    </div>
  );
}

function PromoTable({
  answer,
  onAsk,
}: {
  answer: Extract<ListAnswer<PromoCode>, { status: "ok" }>;
  onAsk: (asked: Ask) => void;
}) {
  const t = useTranslations("backoffice.pricing.promos");
  const c = useTranslations("backoffice.pricing.promos.columns");
  const role = useRole()!;
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me?.account_id : undefined;
  const paged = usePagedList(answer, (client, cursor) => fetchPromoCodes(client, cursor));
  const person = (
    name: string | null,
    at: string | null,
    key: "preparedBy" | "approvedBy" | "stoppedBy",
  ) => (
    <span className="block">
      {t.rich(key, { name: () => <Name>{name ?? t("nameMissing")}</Name> })}
      {at ? (
        <span className="block text-2xs text-muted">
          <DateTime value={at} style="date" />
        </span>
      ) : null}
    </span>
  );
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("title")} caption={t("title")} stacked>
          <THead>
            <Tr>
              <Th>{c("code")}</Th>
              <Th>{c("discount")}</Th>
              <Th>{c("uses")}</Th>
              <Th>{c("people")}</Th>
              <Th>
                <span className="sr-only">{c("action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((code) => {
              const approve = code.state === "draft" && canApprovePromo(role);
              const stop = code.state !== "stopped" && canStopPromo(role);
              return (
                <Tr key={code.id} data-promo={code.id}>
                  <Td label={c("code")}>
                    <span className="flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end">
                      <Ltr mono className="font-semibold">
                        {code.code}
                      </Ltr>
                      <PromoStateBadge state={code.state} />
                    </span>
                  </Td>
                  <Td label={c("discount")}>
                    <span className="flex flex-col items-start group-data-stacked/table:@max-cards:items-end">
                      <Discount code={code} />
                      <span className="text-2xs text-muted">
                        <Period code={code} />
                      </span>
                    </span>
                  </Td>
                  <Td label={c("uses")}>
                    <span className="flex flex-col items-start group-data-stacked/table:@max-cards:items-end">
                      <Uses code={code} />
                      <span className="text-2xs text-muted">
                        {t.rich("perCustomer", {
                          n: () => <Ltr>{code.max_uses_per_customer}</Ltr>,
                        })}
                      </span>
                      <span className="text-2xs text-muted">
                        {t.rich("given", {
                          amount: () => <Money millimes={code.discounted_millimes} />,
                        })}
                      </span>
                    </span>
                  </Td>
                  <Td label={c("people")}>
                    <span className="flex flex-col gap-1">
                      {person(code.created_by_name, code.created_at, "preparedBy")}
                      {code.approved_by
                        ? person(code.approved_by_name, code.approved_at, "approvedBy")
                        : null}
                      {code.state === "draft" ? (
                        <span className="text-muted">{t("notApproved")}</span>
                      ) : null}
                      {code.stopped_by
                        ? person(code.stopped_by_name, code.stopped_at, "stoppedBy")
                        : null}
                    </span>
                  </Td>
                  <Td label={c("action")}>
                    <span className="flex flex-col items-start gap-2">
                      {approve ? (
                        code.created_by === me ? (
                          <span className="text-2xs text-muted">{t("own")}</span>
                        ) : (
                          <Button
                            size="sm"
                            aria-label={t("approveOf", { code: code.code })}
                            onClick={() => onAsk({ step: "approve", code })}
                          >
                            {t("approve")}
                          </Button>
                        )
                      ) : null}
                      {stop ? (
                        <Button
                          size="sm"
                          variant="danger"
                          aria-label={t("stopOf", { code: code.code })}
                          onClick={() => onAsk({ step: "stop", code })}
                        >
                          {t("stop")}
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
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </>
  );
}

/** The confirmation of an approval (it names the terms) or of a stop (it is final). */
function StepDialog({
  asked,
  onClose,
}: {
  asked: Ask | null;
  onClose: (done: boolean, stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.pricing.promos");
  const terms = useTranslations("backoffice.pricing.promos.terms");
  const step = usePromoStep<PromoCode>();
  const approving = asked?.step === "approve";
  const code = asked?.code;
  const close = () => {
    const stale = step.error !== null;
    step.setError(null);
    onClose(false, stale);
  };
  async function confirm({ step: action, code }: Ask) {
    const send = action === "approve" ? approvePromoCode : stopPromoCode;
    const done = await step.run(`${action}:${code.id}`, (client, key) =>
      send(client, code.id, key),
    );
    if (done) onClose(true, false);
  }
  const cost = code ? costOf(code) : null;
  return (
    <ConfirmDialog
      destructive={!approving}
      open={asked !== null}
      title={code ? t(approving ? "approveTitle" : "stopTitle", { code: code.code }) : ""}
      confirm={t(approving ? "approveConfirm" : "stopConfirm")}
      cancel={t("cancel")}
      sending={t("sending")}
      busy={step.busy}
      error={step.error}
      onConfirm={() => asked && void confirm(asked)}
      onClose={close}
    >
      {code && approving ? (
        <>
          <p>{t("approveText")}</p>
          <KeyValue
            items={[
              { term: terms("code"), value: <Ltr mono>{code.code}</Ltr> },
              { term: terms("discount"), value: <Discount code={code} /> },
              { term: terms("dates"), value: <Period code={code} /> },
              { term: terms("maxUses"), value: <Ltr>{code.max_uses}</Ltr> },
              { term: terms("perCustomer"), value: <Ltr>{code.max_uses_per_customer}</Ltr> },
              ...(cost === null
                ? []
                : [{ term: terms("maxCost"), value: <Money millimes={cost} /> }]),
            ]}
          />
        </>
      ) : (
        <>
          <p>{t("stopText")}</p>
          <p>{t("stopKeeps")}</p>
        </>
      )}
    </ConfirmDialog>
  );
}
