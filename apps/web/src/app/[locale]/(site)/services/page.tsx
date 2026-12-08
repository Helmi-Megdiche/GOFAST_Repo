import { Suspense } from "react";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import type { Locale } from "@fastgo/i18n";
import { Alert, Card, Container, Section } from "@fastgo/ui";
import { PageHero } from "@/components/page-hero";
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

/** Services and prices (FE-02, FE-03). Reference: W02-Services, without the price simulator (FE-10 is L2). */
export default async function ServicesPage({ params }: PageParams) {
  const locale = await resolveLocale(params);
  const t = await getTranslations("services");
  const p = await getTranslations("placeholders");
  const c = await getTranslations("common");

  return (
    <>
      <PageHero eyebrow={t("eyebrow")} title={t("title")} />
      <Section compact>
        <Container className="flex flex-col gap-6">
          {usesApi("pricing") ? (
            <Suspense fallback={<Card role="status">{c("loading")}</Card>}>
              <ApiPriceTables locale={locale} />
            </Suspense>
          ) : (
            <PriceTables {...await readPublicCatalog({ locale })} />
          )}

          <Alert tone="warning">
            <b>{t("forbiddenLabel")}</b> {p("list")}. {t("forbiddenNote")}
          </Alert>
        </Container>
      </Section>
    </>
  );
}
