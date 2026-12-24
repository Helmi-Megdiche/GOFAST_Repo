import { Suspense, type ReactNode } from "react";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import type { Locale } from "@fastgo/i18n";
import { Card } from "@fastgo/ui";
import { usesApi } from "@/lib/api/domains";
import { readPublicCatalog, type PublicCatalog } from "@/lib/data/public-catalog";

/** The prices on the API: read for each view (never at build), behind Suspense (GH-164). */
async function ApiCatalog({
  locale,
  render,
}: {
  locale: Locale;
  render: (catalog: PublicCatalog) => ReactNode;
}) {
  // Outside the read: the client turns every error into "unavailable", Next's signal too.
  await connection();
  return render(await readPublicCatalog({ locale }));
}

/** Same pattern as /services: Suspense and `connection()` when the prices are on the API, else a direct read. */
export async function CatalogView({
  locale,
  render,
  quiet = false,
}: {
  locale: Locale;
  render: (catalog: PublicCatalog) => ReactNode;
  /** No loading card: another view of the page already says it loads. */
  quiet?: boolean;
}) {
  if (!usesApi("pricing")) return render(await readPublicCatalog({ locale }));
  const c = await getTranslations({ locale, namespace: "common" });
  return (
    <Suspense fallback={quiet ? null : <Card role="status">{c("loading")}</Card>}>
      <ApiCatalog locale={locale} render={render} />
    </Suspense>
  );
}
