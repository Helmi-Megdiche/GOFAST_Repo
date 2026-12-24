"use client";

import { useTranslations } from "next-intl";
import { Card, CardHeader, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { DateTime, Money } from "@/components/money";
import { apiKeysPort } from "@/lib/data";
import { LoadError, Loading } from "./load-state";

/** P08 "Environnement de test": the latest orders made with a test key, to see that they arrive. */
export function TestOrdersCard() {
  const t = useTranslations("apiKeys.test");
  const tPage = useTranslations("apiKeys");
  const { state, reload } = useLoader(
    (session) => apiKeysPort().listTestOrders(session),
    "api-test-orders",
  );

  return (
    <Card flush as="section" aria-labelledby="api-test-heading">
      <CardHeader className="flex-col items-start gap-1">
        <h2 id="api-test-heading" className="text-h4">
          {t("title")}
        </h2>
        <p className="text-sm text-muted">{t("text")}</p>
      </CardHeader>
      {state.status === "loading" ? (
        <div className="p-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : state.status === "error" ? (
        <div className="p-5">
          <LoadError title={t("error")} retry={tPage("error.retry")} onRetry={reload} />
        </div>
      ) : state.data.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <div className="max-sm:p-3">
          <Table stacked label={t("tableLabel")} caption={t("tableLabel")}>
            <THead>
              <Tr>
                <Th>{t("tracking")}</Th>
                <Th>{t("recipient")}</Th>
                <Th alignEnd>{t("total")}</Th>
                <Th>{t("date")}</Th>
              </Tr>
            </THead>
            <TBody>
              {state.data.map((order) => (
                <Tr key={order.id}>
                  <Td label={t("tracking")}>
                    <Ltr mono className="whitespace-nowrap">
                      {order.trackingNumber}
                    </Ltr>
                  </Td>
                  <Td label={t("recipient")}>
                    <bdi className="min-w-0 break-words">{order.recipientName ?? t("noName")}</bdi>
                  </Td>
                  <Td label={t("total")} alignEnd>
                    <span className="whitespace-nowrap">
                      <Money millimes={order.totalMillimes} />
                    </span>
                  </Td>
                  <Td label={t("date")}>
                    <DateTime value={order.createdAt} />
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </Card>
  );
}
