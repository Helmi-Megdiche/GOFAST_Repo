"use client";

import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Card, Icon, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import {
  QUOTE_VIEWS,
  canPrepareQuote,
  fetchQuotes,
  parseQuotesFilters,
  quoteListQuery,
  quotesSearch,
  type Quote,
  type QuoteQuery,
} from "@/lib/merchant-quotes";
import { DateOnly, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK, ViewChips, useRole } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useForbidden } from "../pricing/use-forbidden";
import { useAddressFilters } from "../use-address-filters";
import { QuoteBadges } from "./shared";

/** A25 "Devis" (GES-10, DR14): the merchant quotes, newest first, with the status chip in the address. */
export function QuotesTab({ onForbidden }: { onForbidden: () => void }) {
  const t = useTranslations("backoffice.quotes");
  const role = useRole();
  const params = useSearchParams();
  const [filters, move] = useAddressFilters(
    parseQuotesFilters(new URLSearchParams(params.toString())),
    quotesSearch,
  );
  const query = quoteListQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchQuotes(client, query),
    `quotes:${filters.view}`,
  );
  useForbidden(answer, onForbidden);
  if (!role) return null;
  return (
    <Card as="section" flush aria-labelledby="quotes-title" className="flex min-w-0 flex-col">
      <div className="flex flex-col gap-3 px-5 pt-5 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="quotes-title" className="text-h4">
            {t("list.title")}
          </h2>
          {canPrepareQuote(role) ? (
            <Button as={Link} href="/contrats/devis/nouveau">
              <Icon name="plus" size="sm" />
              {t("new")}
            </Button>
          ) : null}
        </div>
        <ViewChips
          label={t("list.viewsLabel")}
          views={QUOTE_VIEWS}
          current={filters.view}
          text={(view) => (view === "all" ? t("list.all") : t(`views.${view}`))}
          onPick={(view) => move({ view })}
        />
      </div>
      {answer === null ? (
        <div className="p-5">
          <Loading>{t("list.loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="p-5">
          <ReadError message={t("list.error")} retry={t("retry")} onRetry={reload} />
        </div>
      ) : (
        <QuoteTable key={filters.view} answer={answer} query={query} />
      )}
    </Card>
  );
}

function QuoteTable({
  answer,
  query,
}: {
  answer: Extract<ListAnswer<Quote>, { status: "ok" }>;
  query: QuoteQuery;
}) {
  const t = useTranslations("backoffice.quotes.list");
  const paged = usePagedList(answer, (client, cursor) => fetchQuotes(client, query, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("title")} caption={t("title")} stacked>
          <THead>
            <Tr>
              <Th>{t("number")}</Th>
              <Th>{t("shop")}</Th>
              <Th>{t("state")}</Th>
              <Th>{t("validUntil")}</Th>
              <Th>{t("preparedBy")}</Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((quote) => (
              <Tr key={quote.id} data-quote={quote.number}>
                <Td label={t("number")}>
                  <Link
                    href={`/contrats/devis/${quote.id}`}
                    className={LINK}
                    aria-label={t("open", { number: quote.number })}
                  >
                    <Ltr mono>{quote.number}</Ltr>
                  </Link>
                </Td>
                <Td label={t("shop")}>
                  <bdi className="font-semibold">{quote.shop}</bdi>
                </Td>
                <Td label={t("state")}>
                  <QuoteBadges quote={quote} />
                </Td>
                <Td label={t("validUntil")}>
                  <DateOnly value={quote.valid_until} />
                </Td>
                <Td label={t("preparedBy")}>
                  <Name>{quote.created_by_name ?? t("nameMissing")}</Name>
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
    </>
  );
}
