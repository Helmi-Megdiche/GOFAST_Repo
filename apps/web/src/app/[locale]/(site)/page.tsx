import { Suspense } from "react";
import { connection } from "next/server";
import type { Locale } from "@fastgo/i18n";
import { HomeHero } from "@/components/home/home-hero";
import {
  CoverageBand,
  MerchantsBand,
  OffersSection,
  PromiseStrip,
  StepsSection,
} from "@/components/home/home-sections";
import { usesApi } from "@/lib/api/domains";
import { readPublicCatalog } from "@/lib/data/public-catalog";
import { getServiceOffers } from "@/lib/data/services";
import { buildHomeJsonLd, serializeJsonLd } from "@/lib/json-ld";
import { SITE_URL } from "@/lib/seo";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) => localizedMetadata(params, "", "home");

/** The offer cards on the API: read for each view (never at build), behind Suspense (GH-164). */
async function ApiOffers({ locale }: { locale: Locale }) {
  // Outside the read: the client turns every error into "unavailable", Next's signal too.
  await connection();
  const { catalog, unavailable } = await readPublicCatalog({ locale });
  return <OffersSection offers={catalog.offers} state={unavailable ? "unavailable" : "ready"} />;
}

/** Home (FE-01). References: Main, Main-AR, Main-EN. */
export default async function HomePage({ params }: PageParams) {
  const locale = await resolveLocale(params);
  const { offers } = await getServiceOffers();

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(buildHomeJsonLd({ siteUrl: SITE_URL, locale })),
        }}
      />
      <HomeHero />
      <PromiseStrip />
      {usesApi("pricing") ? (
        // The names and delays show at once; only the prices wait. The mock's are all empty.
        <Suspense fallback={<OffersSection offers={offers} state="loading" />}>
          <ApiOffers locale={locale} />
        </Suspense>
      ) : (
        <OffersSection offers={offers} />
      )}
      <StepsSection />
      <MerchantsBand />
      <CoverageBand />
    </>
  );
}
