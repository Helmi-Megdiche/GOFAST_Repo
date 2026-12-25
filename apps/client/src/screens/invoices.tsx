import { useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Badge, Button, Card, cn, Icon, Ltr } from "@fastgo/ui";
import { AppFrameProvider } from "@/components/account/app-frame";
import { InvoiceDetailView } from "@/components/account/invoice-detail";
import { InvoiceStatusBadge } from "@/components/account/invoices-list";
import { useLoader } from "@/components/account/use-loader";
import { DateTime, Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { invoicesPort } from "@/lib/data";
import { useSession } from "@/lib/data/use-session";
import { Heading } from "~/components/heading";
import { UNDER_CLOCK } from "~/components/screen-header";
import { Page, PADDED } from "~/components/page";
import { FRAME } from "~/lib/frame";

/** AC17, a tab: signed out it offers the sign-in, as the account tab does. */
export function InvoicesScreen() {
  const t = useTranslations();
  const locale = useLocale();
  const session = useSession();
  return (
    <div className="flex flex-1 flex-col">
      <header
        className={cn(
          "flex min-h-16 items-center bg-surface px-4 pt-[var(--inset-top)]",
          UNDER_CLOCK,
        )}
      >
        <Heading key={locale} className="text-xl font-semibold">
          {t("clientApp.tabs.invoices")}
        </Heading>
      </header>
      {session ? (
        <Invoices key={session.accountId} />
      ) : (
        <div className="bg-surface px-4 pb-4">
          <Button as={Link} href="/connexion" size="lg" fullWidth>
            {t("auth.signIn.submit")}
          </Button>
        </div>
      )}
    </div>
  );
}

function Invoices() {
  const t = useTranslations("invoices.list");
  const a = useTranslations("clientApp.invoices");
  const { state, reload } = useLoader((session) => invoicesPort().list(session), "invoices");

  if (state.status === "loading")
    return (
      <p aria-busy="true" className="p-4 text-muted">
        {t("loading")}
      </p>
    );
  if (state.status === "error")
    return (
      <div className="p-4">
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t("error.title")}
            <Button size="sm" variant="secondary" className="h-12" onClick={reload}>
              {t("error.retry")}
            </Button>
          </span>
        </Alert>
      </div>
    );
  const { rows, dueMillimes } = state.data;
  return (
    <>
      <div className="p-4">
        <Card className="flex flex-col gap-1">
          <p className="text-sm text-muted">{t("dueLabel")}</p>
          <p className="font-display text-2xl font-bold">
            <Money millimes={dueMillimes} />
          </p>
          <p className="text-sm text-muted">{dueMillimes > 0 ? t("dueSome") : a("upToDate")}</p>
        </Card>
      </div>
      {rows.length === 0 ? (
        <div className="flex flex-col gap-1 bg-surface p-4 text-sm">
          <h2 className="font-semibold">{t("emptyTitle")}</h2>
          <p className="text-muted">{t("emptyText")}</p>
        </div>
      ) : (
        <ul className="flex flex-col bg-surface">
          {rows.map((row) => (
            <li key={row.number}>
              <Link
                href={`/compte/factures/${row.number}`}
                className="flex min-h-16 items-center gap-3 border-b border-line px-4 py-2 text-ink no-underline"
              >
                <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill-subtle">
                  <Icon name="rcpt" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <Ltr mono className="self-start text-sm">
                    {row.number}
                  </Ltr>
                  <span className="text-xs text-muted">
                    {a.rich("rowLine", {
                      date: () => <DateTime value={row.issuedAt} style="mediumDate" />,
                      amount: () => (
                        <Money
                          millimes={
                            row.kind === "creditNote" ? -row.totalMillimes : row.totalMillimes
                          }
                        />
                      ),
                    })}
                  </span>
                </span>
                <span className="flex-none">
                  {row.status ? (
                    <InvoiceStatusBadge status={row.status} />
                  ) : (
                    <Badge tone="neutral">{t("creditNote")}</Badge>
                  )}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** The website's invoice or credit note, without its "back" link: the header has the arrow. */
export function InvoiceScreen() {
  const t = useTranslations("clientApp.tabs");
  const { number = "" } = useParams();
  return (
    <Page title={t("invoices")} className={`${PADDED} [&_h2+span]:self-start`}>
      <AppFrameProvider value={FRAME}>
        <InvoiceDetailView key={number} number={number} hideBackLink />
      </AppFrameProvider>
    </Page>
  );
}
