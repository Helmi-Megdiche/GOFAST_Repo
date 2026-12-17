import { getTranslations } from "next-intl/server";
import { Container, Section } from "@fastgo/ui";
import { PageHero } from "@/components/page-hero";
import { CityLinks } from "@/components/zones/city-links";
import { ZoneCheckForm } from "@/components/zones/zone-check-form";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/zones", "zones");

/** Served areas (FE-04, W05-Zones), without the schematic map (FE-10 is L2). */
export default async function ZonesPage({ params }: PageParams) {
  await resolveLocale(params);
  const t = await getTranslations("zones");
  const p = await getTranslations("placeholders");

  return (
    <>
      <PageHero title={t("title")} lead={t("launch", { city: p("city") })} />
      <Section compact>
        <Container className="flex flex-col gap-8">
          <ZoneCheckForm />
          <div className="flex flex-col gap-3">
            <h2 className="text-h4">{t("cities")}</h2>
            <CityLinks label={t("cities")} />
          </div>
        </Container>
      </Section>
    </>
  );
}
