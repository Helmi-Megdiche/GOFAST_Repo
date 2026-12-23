import { getTranslations } from "next-intl/server";
import { Container, Section } from "@fastgo/ui";
import { PageHero } from "@/components/page-hero";
import { CityLinks } from "@/components/zones/city-links";
import { ZoneCheckForm } from "@/components/zones/zone-check-form";
import { ZoneExplorer } from "@/components/zones/zone-explorer";
import { usesApi } from "@/lib/api/domains";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/zones", "zones");

/** Served areas (FE-04, W05-Zones); on the API, the coverage map and list (FE-10). */
export default async function ZonesPage({ params }: PageParams) {
  await resolveLocale(params);
  const t = await getTranslations("zones");
  const p = await getTranslations("placeholders");

  return (
    <>
      <PageHero title={t("title")} lead={t("launch", { city: p("city") })} />
      <Section compact>
        <Container className="flex flex-col gap-8">
          {usesApi("pricing") ? <ZoneExplorer /> : <ZoneCheckForm />}
          <div className="flex flex-col gap-3">
            <h2 className="text-h4">{t("cities")}</h2>
            <CityLinks label={t("cities")} />
          </div>
        </Container>
      </Section>
    </>
  );
}
