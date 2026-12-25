"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Icon, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { signInAgain } from "@/components/pro/parts";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { AuthRequiredError } from "@/lib/api/errors";
import { claimsPort, profilePort } from "@/lib/data";
import type { ClaimsPage } from "@/lib/data/claims";
import { useSession } from "@/lib/data/use-session";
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

type Props = {
  space: OrderSpace;
  /** "rows": the app's list (AC18). */
  look?: "table" | "rows";
};

/** C06 (ESP-06): the account's claims, most recently updated first. */
export function ClaimsList({ space, look = "table" }: Props) {
  const t = useTranslations("claims.list");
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
  return <ClaimRows first={state.data} space={space} look={look} />;
}

/**
 * The first page and the ones asked with "show more" (GH-239), as the merchant's COD payouts do. A new account or a reload
 * unmounts this, so a late answer of the old list is dropped.
 */
function ClaimRows({ first, space, look }: Required<Props> & { first: ClaimsPage }) {
  const t = useTranslations("claims.list");
  const locale = useLocale();
  const session = useSession();
  const [more, setMore] = useState<ClaimsPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const rows = [...first.items, ...(more?.items ?? [])];
  const cursor = more ? more.nextCursor : first.nextCursor;

  async function loadMore() {
    if (!session || !cursor || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const page = await claimsPort().list(session, cursor);
      setMore((before) => ({
        items: [...(before?.items ?? []), ...page.items],
        nextCursor: page.nextCursor,
      }));
    } catch (error) {
      if (error instanceof AuthRequiredError) signInAgain(locale);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <ClaimTable rows={rows} space={space} look={look} />
      {failed ? <Alert tone="error">{t("moreError")}</Alert> : null}
      {cursor ? (
        <Button className="self-start" variant="secondary" onClick={loadMore} disabled={busy}>
          {t("more")}
        </Button>
      ) : null}
    </div>
  );
}

function ClaimTable({ rows, space, look }: Required<Props> & { rows: ClaimsPage["items"] }) {
  const { claims, merchant } = ORDER_SPACES[space];
  const t = useTranslations("claims.list");
  const c = useTranslations("claims.category");
  const app = useTranslations("clientApp.help");
  const rowsLook = look === "rows";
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
