"use client";

import { useTranslations } from "next-intl";
import { Alert, Button, Card, Icon, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { claimsPort, profilePort } from "@/lib/data";
import { ClaimStateBadge } from "./claim-parts";
import { featureAvailable } from "./feature-available";
import { TableCard } from "./orders-list";
import { useLoader } from "./use-loader";

/** C06 (ESP-06): "+ Nouvelle demande", next to the page title. */
export function NewClaimButton({ space }: { space: OrderSpace }) {
  const t = useTranslations("claims.list");
  if (!featureAvailable(profilePort(), "claims")) return null;
  return (
    <Button as={Link} href={`${ORDER_SPACES[space].claims}/nouvelle`} className="max-sm:w-full">
      <Icon name="plus" />
      {t("new")}
    </Button>
  );
}

/** C06 (ESP-06): the account's claims, most recently updated first. */
export function ClaimsList({ space }: { space: OrderSpace }) {
  const { claims, merchant } = ORDER_SPACES[space];
  const t = useTranslations("claims.list");
  const c = useTranslations("claims.category");
  const { state, reload } = useLoader((session) => claimsPort().list(session), "claims");

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }
  const rows = state.data;
  if (rows.length === 0) {
    return (
      <Card className="flex flex-col items-start gap-3">
        <h2 className="text-h4">{t("emptyTitle")}</h2>
        <p className="text-muted">{t(merchant ? "emptyTextCompany" : "emptyText")}</p>
      </Card>
    );
  }
  return (
    <TableCard>
      <Table label={t("title")} caption={t("caption")} stacked>
        <THead>
          <Tr>
            <Th>{t("columns.ref")}</Th>
            <Th>{t("columns.subject")}</Th>
            <Th>{t("columns.order")}</Th>
            <Th>{t("columns.status")}</Th>
            <Th>{t("columns.updated")}</Th>
            <Th>
              <span className="sr-only">{t("columns.action")}</span>
            </Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((row) => (
            <Tr key={row.ref}>
              <Td label={t("columns.ref")}>
                <Ltr mono>{row.ref}</Ltr>
              </Td>
              <Td label={t("columns.subject")}>{c(row.category)}</Td>
              <Td label={t("columns.order")}>
                <Ltr mono>{row.orderCode}</Ltr>
              </Td>
              <Td label={t("columns.status")}>
                <ClaimStateBadge state={row.state} />
              </Td>
              <Td label={t("columns.updated")}>
                <DateTime value={row.updatedAt} />
              </Td>
              <Td>
                <Button
                  as={Link}
                  href={`${claims}/${row.ref}`}
                  size="sm"
                  variant="secondary"
                  aria-label={t("openOf", { ref: row.ref })}
                >
                  {t("open")}
                </Button>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </TableCard>
  );
}
