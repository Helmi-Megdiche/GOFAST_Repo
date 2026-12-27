"use client";

import { useTranslations } from "next-intl";
import { Alert, Button, Card, KpiTile, Ltr } from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { merchantMoneyPort, ordersPort } from "@/lib/data";
import { deliveryRate, reasonShares } from "@/lib/data/merchant-math";
import type { CreditBalance, MerchantDashboard } from "@/lib/data/merchant-money";
import { useSession } from "@/lib/data/use-session";
import { DeliveriesChart } from "./home-chart";
import { WaitingNotice } from "@/components/recurring/waiting-notice";
import { LoadError, Loading } from "./load-state";
import { CodDue, ShareBar, amountTag } from "./parts";

/**
 * P01 (MER7): the figures of the company. The figures and the outstanding balance are two reads:
 * each shows its own loading and error state and never hides the other.
 */
export function HomeView() {
  const t = useTranslations("merchantHome");
  const m = useTranslations("merchantOrders");
  // H5: the money tiles are the admins'. A `user` asks for no balance.
  const admin = useSession()?.role === "admin";
  const figures = useLoader(
    (session) => merchantMoneyPort().dashboard(session),
    "merchant-dashboard",
  );
  const balance = useLoader(
    (session) =>
      session.role === "admin" ? merchantMoneyPort().creditBalance(session) : Promise.resolve(null),
    "merchant-balance",
  );
  // R208: the notice is an extra read; when it fails, the page stands without it.
  const prices = useLoader(
    (session) => ordersPort().listPricesToAnswer(session),
    "merchant-prices",
  );
  const data = figures.state.status === "ready" ? figures.state.data : null;
  // An admin lowered while signed in: `cod` comes back null and the balance is refused. No money tile then.
  const money = admin && data?.cod !== null;

  return (
    <div className="flex flex-col gap-4">
      <WaitingNotice space="merchant" />
      {prices.state.status === "ready" && prices.state.data.length > 0 ? (
        <PricesNotice codes={prices.state.data} />
      ) : null}
      {data && data.parcels.delivery_failed > 0 ? (
        <Alert tone="warning">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <strong>{t("failedAlert", { count: data.parcels.delivery_failed })}</strong>{" "}
              {t("failedDetail")}
            </span>
            <Button
              as={Link}
              href="/pro/commandes?statut=remise-ratee"
              size="sm"
              variant="secondary"
            >
              {m("viewOrders")}
            </Button>
          </span>
        </Alert>
      ) : null}
      {figures.state.status === "error" ? (
        <LoadError title={t("error.figures")} retry={t("error.retry")} onRetry={figures.reload} />
      ) : null}
      {figures.state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
      <div className={`grid gap-4 sm:grid-cols-2 ${money ? "xl:grid-cols-4" : ""}`}>
        {data ? <FigureTiles data={data} /> : null}
        {money && balance.state.status === "ready" && balance.state.data ? (
          <BalanceTile balance={balance.state.data} />
        ) : null}
        {money && balance.state.status === "error" ? (
          <div className="min-w-0">
            <LoadError
              title={t("error.balance")}
              retry={t("error.retry")}
              onRetry={balance.reload}
            />
          </div>
        ) : null}
      </div>
      {data ? (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Card className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-h4">{t("chartTitle")}</h2>
              <p className="text-xs text-muted">{t("chartSpan")}</p>
            </div>
            <DeliveriesChart days={data.deliveries_by_day} />
          </Card>
          <ReturnReasons reasons={data.return_reasons} />
        </div>
      ) : null}
    </div>
  );
}

const PRICE_LINKS = 5;

/** R208: the orders whose delivery waits for the merchant to accept a new price. */
function PricesNotice({ codes }: { codes: string[] }) {
  const t = useTranslations("merchantHome.prices");
  const rest = codes.length - PRICE_LINKS;
  return (
    <Alert tone="warning">
      <strong>{t("title", { count: codes.length })}</strong>
      <ul className="mt-2 flex flex-wrap items-center gap-2">
        {codes.slice(0, PRICE_LINKS).map((code) => (
          <li key={code}>
            <Link
              href={`/pro/commandes/${code}`}
              className="flex min-h-9 items-center rounded-sm border border-line bg-surface px-3 font-semibold text-ink underline"
            >
              <Ltr mono>{code}</Ltr>
            </Link>
          </li>
        ))}
        {rest > 0 ? <li className="font-semibold">{t("more", { count: rest })}</li> : null}
      </ul>
    </Alert>
  );
}

function FigureTiles({ data }: { data: MerchantDashboard }) {
  const t = useTranslations("merchantHome");
  const rate = deliveryRate(data.results_30d);
  const cod = data.cod;
  return (
    <>
      <KpiTile
        label={t("inProgress")}
        value={<Ltr>{data.parcels.in_progress}</Ltr>}
        detail={t("toCollect", { count: data.parcels.to_collect_today })}
      />
      <KpiTile
        label={t("rate")}
        value={
          rate === null ? (
            <span className="text-base">{t("rateNone")}</span>
          ) : (
            <Ltr>{t("percent", { percent: rate })}</Ltr>
          )
        }
        detail={t("rateDetail")}
      />
      {cod ? (
        <KpiTile
          label={t("codToCome")}
          value={<Money millimes={cod.to_prepare_millimes + cod.to_transfer_millimes} />}
          detail={<CodDue cod={cod} />}
        />
      ) : null}
    </>
  );
}

function BalanceTile({ balance }: { balance: CreditBalance }) {
  const t = useTranslations("merchantHome");
  return (
    <KpiTile
      label={t("balance")}
      value={<Money millimes={balance.outstanding_millimes} />}
      detail={
        balance.credit_limit_millimes === null
          ? t("balanceNoContract")
          : t.rich("balanceLimit", { amount: amountTag(balance.credit_limit_millimes) })
      }
    />
  );
}

function ReturnReasons({ reasons }: { reasons: MerchantDashboard["return_reasons"] }) {
  const t = useTranslations("merchantHome");
  const label = useTranslations("parcels.failure");
  const shares = reasonShares(reasons);
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <h2 className="text-h4">{t("reasonsTitle")}</h2>
      {shares.length === 0 ? (
        <p className="text-sm text-muted">{t("reasonsNone")}</p>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {shares.map((share) => (
            <ShareBar
              key={share.reason_code}
              label={label(share.reason_code)}
              value={<Ltr>{t("percent", { percent: share.percent })}</Ltr>}
              percent={share.percent}
            />
          ))}
        </ul>
      )}
      <Link
        href="/pro/retours"
        className="inline-flex min-h-11 items-center self-start font-semibold text-ink underline underline-offset-4"
      >
        {t("reasonsLink")}
      </Link>
    </Card>
  );
}
