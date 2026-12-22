"use client";

import { useTranslations } from "next-intl";
import { Button, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { DateOnly, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import { fetchPayouts, type CodPayout, type CodPayoutQuery } from "@/lib/cod";
import { MoreFooter, usePagedList } from "../list";
import { LINK, PayoutStatusBadge } from "./shared";

/** The payouts of a page of GET /v1/cod-payouts (A23, and one company's on A11). */
export function PayoutTable({
  answer,
  query,
  showMerchant,
}: {
  answer: Extract<ListAnswer<CodPayout>, { status: "ok" }>;
  query: CodPayoutQuery;
  showMerchant: boolean;
}) {
  const t = useTranslations("backoffice.payouts");
  const paged = usePagedList(answer, (client, cursor) => fetchPayouts(client, query, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              {showMerchant ? <Th>{t("columns.merchant")}</Th> : null}
              <Th>{t("columns.period")}</Th>
              <Th alignEnd>{t("columns.parcels")}</Th>
              <Th alignEnd>{t("columns.collected")}</Th>
              <Th alignEnd>{t("columns.deductions")}</Th>
              <Th alignEnd>{t("columns.net")}</Th>
              <Th>{t("columns.status")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((payout) => (
              <Tr key={payout.id} data-payout={payout.id}>
                {showMerchant ? (
                  <Td label={t("columns.merchant")}>
                    <Link href={`/clients/${payout.company_id}`} className={LINK}>
                      <Name>{payout.company_name}</Name>
                    </Link>
                  </Td>
                ) : null}
                <Td label={t("columns.period")}>
                  <span>
                    {t.rich("period", {
                      from: () => <DateOnly value={payout.period_from} />,
                      to: () => <DateOnly value={payout.period_to} />,
                    })}
                  </span>
                </Td>
                <Td alignEnd label={t("columns.parcels")}>
                  <Ltr>{payout.parcel_count}</Ltr>
                </Td>
                <Td alignEnd label={t("columns.collected")}>
                  <Money millimes={payout.collected_millimes} />
                </Td>
                <Td alignEnd label={t("columns.deductions")}>
                  <Money millimes={payout.fees_millimes + payout.deducted_millimes} />
                </Td>
                <Td alignEnd label={t("columns.net")}>
                  <Money millimes={payout.net_millimes} />
                </Td>
                <Td label={t("columns.status")}>
                  <PayoutStatusBadge payout={payout} />
                </Td>
                <Td label={t("columns.action")}>
                  <Button
                    as={Link}
                    href={`/reversements/${payout.id}`}
                    size="sm"
                    variant="ghost"
                    aria-label={t("openOf", { company: payout.company_name })}
                  >
                    {t("open")}
                  </Button>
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
