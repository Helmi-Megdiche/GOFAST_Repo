"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Icon, KeyValue, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { RequireSession } from "@/components/account/require-session";
import { useLoader } from "@/components/account/use-loader";
import { DateTime, Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { merchantMoneyPort } from "@/lib/data";
import type { CodPayoutDetail } from "@/lib/data/merchant-money";
import { AdminOnly } from "./admin-only";
import { LoadError, Loading } from "./load-state";
import { amountTag, dayTag } from "./parts";

/** P05 (MER7, PRO-04, R707): one payout, parcel by parcel. The h1 is here: it names the week. */
export function PayoutView({ id }: { id: string }) {
  const t = useTranslations("merchantPayout");
  const tCod = useTranslations("merchantCod");
  const { state, reload } = useLoader(
    // H5: a `user` asks for nothing; the notice below says why.
    (session) =>
      session.role === "admin" ? merchantMoneyPort().payout(session, id) : Promise.resolve(null),
    `merchant-payout-${id}`,
  );
  const payout = state.status === "ready" ? state.data : null;
  const locale = useLocale() as Locale;
  const pdf = payout ? merchantMoneyPort().payoutPdfHref(payout.id, locale) : null;

  return (
    <div className="flex flex-col gap-4">
      <Link
        href="/pro/cod"
        className="flex items-center gap-1.5 text-sm font-semibold text-orange-dark"
      >
        <Icon name="al" size="sm" />
        {t("back")}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0 text-2xl font-bold text-ink">
          {payout
            ? t.rich("title", {
                from: dayTag(payout.period_from),
                to: dayTag(payout.period_to),
              })
            : t("titlePlain")}
        </h1>
        {pdf ? (
          <Button as="a" href={pdf} download variant="secondary">
            <Icon name="dl" />
            {t("pdf")}
          </Button>
        ) : null}
      </div>
      <RequireSession kind="merchant">
        <AdminOnly message={tCod("adminOnly")}>
          {() => (
            <>
              {state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
              {state.status === "error" ? (
                <LoadError title={t("error")} retry={t("retry")} onRetry={reload} />
              ) : null}
              {state.status === "ready" && !state.data ? (
                <Card className="flex flex-col items-start gap-3">
                  <h2 className="text-h4">{t("notFound.title")}</h2>
                  <p className="text-muted">{t("notFound.text")}</p>
                  <Button as={Link} href="/pro/cod" variant="secondary">
                    {t("back")}
                  </Button>
                </Card>
              ) : null}
              {payout ? <Detail payout={payout} /> : null}
            </>
          )}
        </AdminOnly>
      </RequireSession>
    </div>
  );
}

function Detail({ payout }: { payout: CodPayoutDetail }) {
  const t = useTranslations("merchantPayout");
  const summary = [
    { term: t("summary.parcels"), value: <Ltr>{payout.parcel_count}</Ltr> },
    { term: t("summary.collected"), value: <Money millimes={payout.collected_millimes} /> },
    { term: t("summary.fees"), value: <Money millimes={-payout.fees_millimes} /> },
    ...(payout.deducted_millimes > 0
      ? [{ term: t("summary.deducted"), value: <Money millimes={-payout.deducted_millimes} /> }]
      : []),
  ];
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
      <div className="flex min-w-0 flex-col gap-4">
        <Card flush>
          <Table label={t("parcelsTitle")} caption={t("parcelsTitle")} stacked>
            <THead>
              <Tr>
                <Th>{t("columns.parcel")}</Th>
                <Th>{t("columns.recipient")}</Th>
                <Th alignEnd>{t("columns.collected")}</Th>
                <Th alignEnd>{t("columns.fee")}</Th>
                <Th alignEnd>{t("columns.net")}</Th>
              </Tr>
            </THead>
            <TBody>
              {payout.lines.map((line) => (
                <Tr key={line.parcel_id}>
                  <Td label={t("columns.parcel")}>
                    <span className="flex flex-col">
                      <Link
                        href={`/pro/commandes/${line.tracking_number}`}
                        className="font-semibold text-orange-dark underline"
                      >
                        <Ltr mono className="whitespace-nowrap">
                          {line.tracking_number}
                        </Ltr>
                      </Link>
                      <span className="text-2xs text-muted">
                        {t.rich("deliveredOn", {
                          date: () => <DateTime value={line.delivered_at} style="date" />,
                        })}
                      </span>
                    </span>
                  </Td>
                  <Td label={t("columns.recipient")}>
                    {line.recipient_name ? (
                      <bdi>{line.recipient_name}</bdi>
                    ) : (
                      <span className="text-muted">{t("erased")}</span>
                    )}
                  </Td>
                  <Td alignEnd label={t("columns.collected")}>
                    <span className="flex flex-col items-end">
                      <Money millimes={line.collected_millimes} />
                      {line.collected_millimes !== line.cod_millimes ? (
                        <span className="text-2xs text-muted">
                          {t.rich("asked", { amount: amountTag(line.cod_millimes) })}
                        </span>
                      ) : null}
                    </span>
                  </Td>
                  <Td alignEnd label={t("columns.fee")}>
                    <Money millimes={line.fee_millimes} />
                  </Td>
                  <Td alignEnd label={t("columns.net")}>
                    <Money millimes={line.collected_millimes - line.fee_millimes} />
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </Card>
        {payout.deductions.length > 0 ? (
          <Card className="flex flex-col gap-3">
            <h2 className="text-h4">{t("deductionsTitle")}</h2>
            <KeyValue
              items={payout.deductions.map((deduction) => ({
                term: t.rich("deduction", {
                  num: () => <Ltr mono>{deduction.invoice_number}</Ltr>,
                  date: dayTag(deduction.due_on),
                }),
                value: <Money millimes={-deduction.amount_millimes} />,
              }))}
            />
          </Card>
        ) : null}
      </div>
      <Card className="flex min-w-0 flex-col gap-3">
        <h2 className="text-h4">{t("summary.title")}</h2>
        <KeyValue items={summary} />
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-line pt-3">
          <span className="font-semibold">{t("summary.net")}</span>
          <strong className="text-xl" data-net>
            <Money millimes={payout.net_millimes} />
          </strong>
        </div>
      </Card>
    </div>
  );
}
