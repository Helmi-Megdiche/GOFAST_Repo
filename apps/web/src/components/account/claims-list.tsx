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
export function ClaimsList({
  space,
  look = "table",
}: {
  space: OrderSpace;
  /** "rows": the app's list (AC18). */
  look?: "table" | "rows";
}) {
  const { claims, merchant } = ORDER_SPACES[space];
  const t = useTranslations("claims.list");
  const c = useTranslations("claims.category");
  const app = useTranslations("clientApp.help");
  const rowsLook = look === "rows";
  const { state, reload } = useLoader((session) => claimsPort().list(session), "claims");

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className={rowsLook ? "bg-surface p-4 text-muted" : "text-muted"}>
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
  if (rows.length === 0 && rowsLook) {
    return (
      <div className="flex flex-col gap-1 bg-surface p-4 text-sm">
        <p className="font-semibold">{t("emptyTitle")}</p>
        <p className="text-muted">{t("emptyText")}</p>
      </div>
    );
  }
  if (rowsLook) {
    return (
      <ul className="flex flex-col bg-surface">
        {rows.map((row) => (
          <li key={row.ref}>
            <Link
              href={`${claims}/${row.ref}`}
              className="flex min-h-16 items-center gap-3 border-b border-line px-4 py-2 text-ink no-underline"
            >
              <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill-subtle">
                <Icon
                  name={row.state === "open" || row.state === "toComplete" ? "warn" : "check"}
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-semibold">{c(row.category)}</span>
                <span className="text-xs text-muted">
                  {app.rich("claimLine", {
                    ref: () => <Ltr>{row.ref}</Ltr>,
                    date: () => <DateTime value={row.updatedAt} style="mediumDate" />,
                  })}
                </span>
              </span>
              <span className="flex-none">
                <ClaimStateBadge state={row.state} />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    );
  }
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
