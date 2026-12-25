"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, KpiTile } from "@fastgo/ui";
import { InvoiceDetailView } from "@/components/account/invoice-detail";
import { InvoicesTable } from "@/components/account/invoices-list";
import { MonthSelect, TableCard } from "@/components/account/orders-list";
import { useLoader } from "@/components/account/use-loader";
import { Money } from "@/components/money";
import { useRouter } from "@/i18n/navigation";
import { ORDER_SPACES } from "@/lib/account/order-space";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { invoicesPort } from "@/lib/data";
import type { InvoicesSlice } from "@/lib/data/invoices";
import { recentMonths } from "@/lib/data/orders-page";
import type { Session } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { LoadError, Loading } from "./load-state";

/**
 * H5: a company `admin` sees the invoices, a `user` does not. For anyone else the children never
 * mount, so no invoice is asked for. Only the screen knows this rule: the API lets every member of the
 * company read its invoices (EX09). Goes inside `RequireSession`.
 */
function AdminOnly({ children }: { children: (session: Session) => ReactNode }) {
  const t = useTranslations("invoices.company");
  const session = useSession();
  if (session?.role !== "admin") return <Alert tone="info">{t("adminOnly")}</Alert>;
  return <>{children(session)}</>;
}

export function CompanyInvoiceDetail({ number }: { number: string }) {
  return <AdminOnly>{() => <InvoiceDetailView number={number} space="merchant" />}</AdminOnly>;
}

const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/** /pro/factures (ESP-05, EX09). Another account starts from nothing: no earlier row is kept. */
export function CompanyInvoices() {
  return (
    <AdminOnly>{(session) => <Invoices key={session.accountId} session={session} />}</AdminOnly>
  );
}

/** The pages read after the first one; they belong to the first page `of`, and to no other. */
type More = {
  of: InvoicesSlice;
  rows: InvoicesSlice["rows"];
  cursor: string | null;
  status: "idle" | "busy" | "error";
};

function Invoices({ session }: { session: Session }) {
  const t = useTranslations("invoices.company");
  const l = useTranslations("invoices.list");
  const locale = useLocale();
  const router = useRouter();
  const params = useSearchParams();
  const asked = params.get("mois");
  const month = asked && MONTH.test(asked) ? asked : null;
  const port = invoicesPort(undefined, locale);

  const due = useLoader((who) => port.companyDue(who), `pro-invoices-due|${locale}`);
  const first = useLoader(
    (who) => port.page(who, { month, cursor: null }),
    `pro-invoices|${locale}|${month}`,
  );
  const page = first.state.status === "ready" ? first.state.data : null;

  const [more, setMore] = useState<More | null>(null);
  // The first page on screen: an answer for another one (month changed, page left) changes nothing.
  const shown = useRef<InvoicesSlice | null>(null);
  useEffect(() => {
    shown.current = page;
    return () => {
      shown.current = null;
    };
  }, [page]);
  const sending = useRef<InvoicesSlice | null>(null);
  const rest: More | null = page
    ? more?.of === page
      ? more
      : { of: page, rows: [], cursor: page.nextCursor, status: "idle" }
    : null;
  const rows = page && rest ? [...page.rows, ...rest.rows] : [];
  const count = rows.filter((row) => row.kind === "invoice").length;

  // When the last page arrives the button goes away: the focus moves to the first new row.
  const list = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    if (focus) list.current?.querySelector<HTMLElement>(`[data-view="${focus}"]`)?.focus();
  }, [focus]);

  const loadMore = async () => {
    if (!page || !rest?.cursor || sending.current === page) return;
    sending.current = page;
    setMore({ ...rest, status: "busy" });
    try {
      const next = await port.page(session, { month, cursor: rest.cursor });
      if (shown.current !== page) return;
      setMore({
        of: page,
        rows: [...rest.rows, ...next.rows],
        cursor: next.nextCursor,
        status: "idle",
      });
      if (!next.nextCursor) setFocus(next.rows[0]?.number ?? null);
    } catch (error) {
      if (shown.current !== page) return;
      if (error instanceof AuthRequiredError) {
        leaveForSignInOnce(locale, window.location.pathname + window.location.search);
        return;
      }
      setMore({ ...rest, status: "error" });
    } finally {
      if (sending.current === page) sending.current = null;
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {due.state.status === "loading" ? <Loading>{t("dueLoading")}</Loading> : null}
      {due.state.status === "error" ? (
        <LoadError title={t("dueError")} retry={l("error.retry")} onRetry={due.reload} />
      ) : null}
      {due.state.status === "ready" ? (
        <KpiTile
          className="max-w-sm"
          label={t("dueLabel")}
          value={<Money millimes={due.state.data} />}
          detail={due.state.data > 0 ? t("dueSome") : t("dueNone")}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <MonthSelect
          months={recentMonths(new Date())}
          label={t("month")}
          anyLabel={t("allMonths")}
          value={month}
          onChange={(next) =>
            router.replace(
              { pathname: ORDER_SPACES.merchant.invoices, query: next ? { mois: next } : {} },
              { scroll: false },
            )
          }
        />
        <p role="status" className="text-sm text-muted">
          {count > 0 ? t("shown", { count }) : ""}
        </p>
      </div>

      {first.state.status === "loading" ? <Loading>{l("loading")}</Loading> : null}
      {first.state.status === "error" ? (
        <LoadError title={l("error.title")} retry={l("error.retry")} onRetry={first.reload} />
      ) : null}
      {page && rest ? (
        rows.length === 0 && !rest.cursor ? (
          <Card className="flex flex-col items-start gap-2">
            <h2 className="text-h4">{month ? t("emptyMonthTitle") : l("emptyTitle")}</h2>
            <p className="text-muted">{month ? t("emptyMonthText") : t("emptyText")}</p>
          </Card>
        ) : (
          <div ref={list} className="flex flex-col gap-4">
            <TableCard>
              <InvoicesTable rows={rows} example={port.kind === "mock"} space="merchant" />
            </TableCard>
            {rest.status === "error" ? (
              <p role="alert" className="text-sm font-medium text-danger">
                {t("moreError")}
              </p>
            ) : null}
            {rest.cursor ? (
              // Not disabled while busy: a disabled button would lose the focus.
              <Button
                variant="secondary"
                className="self-center"
                aria-disabled={rest.status === "busy" || undefined}
                onClick={() => void loadMore()}
              >
                {rest.status === "busy"
                  ? t("loadingMore")
                  : rest.status === "error"
                    ? l("error.retry")
                    : t("more")}
              </Button>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}
