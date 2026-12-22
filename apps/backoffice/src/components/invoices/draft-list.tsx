"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Money, Month, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { dateOnlyToInstant } from "@/lib/dates";
import { fetchDrafts, type InvoiceDraft } from "@/lib/invoice-drafts";
import { MoreFooter, usePagedList } from "../list";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { DraftStatusBadge } from "./shared";

/** A19, chip "Brouillons" (FIN-02): the monthly drafts not yet issued, oldest month first. */
export function DraftList() {
  const t = useTranslations("backoffice.invoices.drafts");
  const retry = useTranslations("backoffice.invoices")("retry");
  const { answer, reload } = useRead(
    (client) => fetchDrafts(client, { status: "open" }),
    "invoice-drafts",
  );
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={retry} onRetry={reload} />;
  return <DraftTable answer={answer} />;
}

function DraftTable({
  answer,
}: {
  answer: { status: "ok"; items: InvoiceDraft[]; nextCursor: string | null };
}) {
  const t = useTranslations("backoffice.invoices.drafts");
  const open = useTranslations("backoffice.invoices");
  const locale = useLocale() as Locale;
  const paged = usePagedList(answer, (client, cursor) =>
    fetchDrafts(client, { status: "open" }, cursor),
  );
  return (
    <Card flush className="flex min-w-0 flex-col">
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.merchant")}</Th>
              <Th>{t("columns.month")}</Th>
              <Th alignEnd>{t("columns.orders")}</Th>
              <Th alignEnd>{t("columns.total")}</Th>
              <Th>{t("columns.state")}</Th>
              <Th>
                <span className="sr-only">{open("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((draft) => (
              <Tr key={draft.id}>
                <Td label={t("columns.merchant")}>
                  <Name>{draft.company_name}</Name>
                </Td>
                <Td label={t("columns.month")}>
                  <Month value={draft.period} />
                </Td>
                <Td alignEnd label={t("columns.orders")}>
                  <Ltr>{draft.order_count}</Ltr>
                </Td>
                <Td alignEnd label={t("columns.total")}>
                  <Money millimes={draft.total_millimes} />
                </Td>
                <Td label={t("columns.state")}>
                  <DraftStatusBadge draft={draft} />
                </Td>
                <Td label={open("columns.action")}>
                  <Link
                    href={`/factures/brouillons/${draft.id}`}
                    aria-label={t("openOf", {
                      name: draft.company_name,
                      month: formatDate(dateOnlyToInstant(`${draft.period}-01`), locale, "month"),
                    })}
                    className="font-semibold text-orange-dark underline"
                  >
                    {open("open")}
                  </Link>
                </Td>
              </Tr>
            ))}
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
    </Card>
  );
}
