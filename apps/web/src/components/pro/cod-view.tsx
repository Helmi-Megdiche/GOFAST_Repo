"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  Icon,
  KpiTile,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { AuthRequiredError } from "@/lib/api/errors";
import { merchantMoneyPort } from "@/lib/data";
import { downloadCsv } from "@/lib/data/csv";
import type { CodPayoutPage, CodPayoutSummary } from "@/lib/data/merchant-money";
import { allPayouts, payoutsCsv } from "@/lib/data/payout-export";
import type { Session } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { AdminOnly } from "./admin-only";
import { LoadError, Loading } from "./load-state";
import { CodDue, Day, dayTag, signInAgain } from "./parts";

/** P04 (MER7, PRO-04, D10): the COD on its way and the weekly payouts. Two independent reads. */
export function CodView() {
  const t = useTranslations("merchantCod");
  return <AdminOnly message={t("adminOnly")}>{() => <Cod />}</AdminOnly>;
}

function Cod() {
  const t = useTranslations("merchantCod");
  const figures = useLoader(
    (session) => merchantMoneyPort().dashboard(session),
    "merchant-cod-figures",
  );
  const list = useLoader((session) => merchantMoneyPort().payouts(session), "merchant-cod-payouts");
  const cod = figures.state.status === "ready" ? figures.state.data.cod : null;

  return (
    <div className="flex flex-col gap-4">
      {figures.state.status === "error" ? (
        <LoadError title={t("errorFigures")} retry={t("retry")} onRetry={figures.reload} />
      ) : null}
      {figures.state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
      {cod ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <KpiTile
            tone="navy"
            label={t("toReceive")}
            value={<Money millimes={cod.to_prepare_millimes + cod.to_transfer_millimes} />}
            detail={<CodDue cod={cod} />}
          />
          <KpiTile label={t("week")} value={<Money millimes={cod.collected_week_millimes} />} />
          <KpiTile
            label={t("transferring")}
            value={<Money millimes={cod.to_transfer_millimes} />}
          />
          <KpiTile
            label={t("withDrivers")}
            value={<Money millimes={cod.with_drivers_millimes} />}
          />
        </div>
      ) : null}
      {list.state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
      {list.state.status === "error" ? (
        <LoadError title={t("errorList")} retry={t("retry")} onRetry={list.reload} />
      ) : null}
      {list.state.status === "ready" ? <Payouts first={list.state.data} /> : null}
    </div>
  );
}

function Payouts({ first }: { first: CodPayoutPage }) {
  const t = useTranslations("merchantCod");
  const locale = useLocale();
  const session = useSession();
  const [more, setMore] = useState<CodPayoutPage | null>(null);
  const [busy, setBusy] = useState<"more" | "export" | null>(null);
  const [problem, setProblem] = useState<"moreError" | "exportError" | null>(null);
  const items = [...first.items, ...(more?.items ?? [])];
  const cursor = more ? more.next_cursor : first.next_cursor;
  const deducted = items.some((item) => item.deducted_millimes > 0);

  async function run(kind: "more" | "export", work: (session: Session) => Promise<void>) {
    if (!session || busy) return;
    setBusy(kind);
    setProblem(null);
    try {
      await work(session);
    } catch (error) {
      if (error instanceof AuthRequiredError) signInAgain(locale);
      else setProblem(`${kind}Error`);
    } finally {
      setBusy(null);
    }
  }

  const loadMore = () =>
    run("more", async (current) => {
      const page = await merchantMoneyPort().payouts(current, cursor ?? undefined);
      setMore((before) => ({
        items: [...(before?.items ?? []), ...page.items],
        next_cursor: page.next_cursor,
      }));
    });

  const exportAll = () =>
    run("export", async (current) => {
      const all = await allPayouts(merchantMoneyPort(), current);
      const c = (key: string) => t(`columns.${key}` as "columns.week");
      downloadCsv(
        "reversements-cod.csv",
        payoutsCsv(
          all,
          [
            "from",
            "to",
            "payoutOn",
            "parcels",
            "collected",
            "fees",
            "deducted",
            "net",
            "status",
            "transferredOn",
            "reference",
          ].map(c),
          (status) => t(`status.${status}`),
          locale,
        ),
      );
    });

  return (
    <div className="flex flex-col gap-3">
      <Card flush>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <h2 className="text-h4">{t("listTitle")}</h2>
          {items.length > 0 ? (
            <Button size="sm" variant="secondary" onClick={exportAll} disabled={busy !== null}>
              <Icon name="dl" size="sm" />
              {busy === "export" ? t("exporting") : t("export")}
            </Button>
          ) : null}
        </div>
        {items.length === 0 ? (
          <p className="px-5 pb-5 text-muted">{t("empty")}</p>
        ) : (
          <Table label={t("listTitle")} caption={t("listTitle")} stacked>
            <THead>
              <Tr>
                <Th>{t("columns.week")}</Th>
                <Th alignEnd>{t("columns.parcels")}</Th>
                <Th alignEnd>{t("columns.collected")}</Th>
                <Th alignEnd>{t("columns.fees")}</Th>
                {deducted ? <Th alignEnd>{t("columns.deducted")}</Th> : null}
                <Th alignEnd>{t("columns.net")}</Th>
                <Th>{t("columns.status")}</Th>
                <Th>
                  <span className="sr-only">{t("columns.action")}</span>
                </Th>
              </Tr>
            </THead>
            <TBody>
              {items.map((item) => (
                <PayoutRow key={item.id} item={item} deducted={deducted} />
              ))}
            </TBody>
          </Table>
        )}
      </Card>
      {problem ? <Alert tone="error">{t(problem)}</Alert> : null}
      {cursor ? (
        <Button
          className="self-start"
          variant="secondary"
          onClick={loadMore}
          disabled={busy !== null}
        >
          {t("more")}
        </Button>
      ) : null}
    </div>
  );
}

function PayoutRow({ item, deducted }: { item: CodPayoutSummary; deducted: boolean }) {
  const t = useTranslations("merchantCod");
  return (
    <Tr>
      <Td label={t("columns.week")}>
        <span>
          {t.rich("weekRange", { from: dayTag(item.period_from), to: dayTag(item.period_to) })}
        </span>
      </Td>
      <Td alignEnd label={t("columns.parcels")}>
        <Ltr>{item.parcel_count}</Ltr>
      </Td>
      <Td alignEnd label={t("columns.collected")}>
        <Money millimes={item.collected_millimes} />
      </Td>
      <Td alignEnd label={t("columns.fees")}>
        <Money millimes={item.fees_millimes} />
      </Td>
      {deducted ? (
        <Td alignEnd label={t("columns.deducted")}>
          <Money millimes={item.deducted_millimes} />
        </Td>
      ) : null}
      <Td alignEnd label={t("columns.net")}>
        <strong>
          <Money millimes={item.net_millimes} />
        </strong>
      </Td>
      <Td label={t("columns.status")}>
        {item.status === "transferred" ? (
          <Badge tone="success" icon="check">
            {item.transferred_on ? (
              <span>
                {t.rich("transferredOn", { date: () => <Day value={item.transferred_on!} /> })}
              </span>
            ) : (
              t("status.transferred")
            )}
          </Badge>
        ) : (
          <Badge tone={item.status === "offset" ? "neutral" : "warning"} icon="clock">
            {t(`status.${item.status}`)}
          </Badge>
        )}
      </Td>
      <Td>
        <Button as={Link} href={`/pro/cod/${item.id}`} size="sm" variant="secondary">
          {t("statement")}
          <span className="sr-only">
            {" "}
            <Day value={item.payout_on} />
          </span>
        </Button>
      </Td>
    </Tr>
  );
}
