import { Suspense } from "react";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import type { Locale } from "@fastgo/i18n";
import { Alert, Card, Container, Section } from "@fastgo/ui";
import { PageHero } from "@/components/page-hero";
import { PriceSimulator } from "@/components/services/price-simulator";
import { PriceTables } from "@/components/services/price-tables";
import { usesApi } from "@/lib/api/domains";
import { readPublicCatalog } from "@/lib/data/public-catalog";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/services", "services");

/** The prices on the API: read for each view (never at build), behind Suspense (GH-164). */
async function ApiPriceTables({ locale }: { locale: Locale }) {
  // Outside the read: the client turns every error into "unavailable", Next's signal too.
  await connection();
  return <PriceTables {...await readPublicCatalog({ locale })} />;
}

/** Services and prices (FE-02, FE-03); on the API, the price simulator (FE-10). Reference: W02-Services. */
export default async function ServicesPage({ params }: PageParams) {
  const locale = await resolveLocale(params);
  const t = await getTranslations("services");
  const p = await getTranslations("placeholders");
  const c = await getTranslations("common");
  const forbidden = (
    <Alert tone="warning">
      <b>{t("forbiddenLabel")}</b> {p("list")}. {t("forbiddenNote")}
    </Alert>
  );

  return (
    <>
      <PageHero eyebrow={t("eyebrow")} title={t("title")} />
      <Section compact>
        {usesApi("pricing") ? (
          // FE-10: the simulator is first on a phone, and beside the tables from `md`.
          <Container className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_340px]">
            {/* Outside Suspense: a form under it would be replaced while being filled. */}
            <div className="min-w-0 md:col-start-2 md:row-start-1 md:h-full">
              <PriceSimulator />
            </div>
            <div className="flex min-w-0 flex-col gap-6 md:col-start-1 md:row-start-1">
              <Suspense fallback={<Card role="status">{c("loading")}</Card>}>
                <ApiPriceTables locale={locale} />
              </Suspense>
              {forbidden}
            </div>
          </Container>
        ) : (
          <Container className="flex flex-col gap-6">
            <PriceTables {...await readPublicCatalog({ locale })} />
            {forbidden}
          </Container>
        )}
      </Section>
    </>
  );
}
