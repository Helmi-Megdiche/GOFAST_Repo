import { notFound } from "next/navigation";
import { useTranslations } from "next-intl";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Container, Section } from "@fastgo/ui";
import { Breadcrumb } from "@/components/breadcrumb";
import { PageHero } from "@/components/page-hero";
import { PriceValue } from "@/components/placeholder-values";
import { CatalogView } from "@/components/services/catalog-view";
import { CityLinks } from "@/components/zones/city-links";
import { ZoneCheckForm } from "@/components/zones/zone-check-form";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import type { PublicCatalog } from "@/lib/data/public-catalog";
import { buildCityJsonLd, serializeJsonLd } from "@/lib/json-ld";
import { useOfferDelay } from "@/lib/offer-delay";
import { resolveLocale } from "@/lib/page";
import { SITE_URL, pageMetadata } from "@/lib/seo";
import { CITY_PAGES, OFFER_PAGES } from "@/lib/seo-routes";

// Unknown cities are a 404, not an empty page.
export const dynamicParams = false;

type Props = { params: Promise<{ locale: string; city: string }> };

export function generateStaticParams() {
  return routing.locales.flatMap((locale) =>
    CITY_PAGES.map((city) => ({ locale, city: city.slug })),
  );
}

export async function generateMetadata({ params }: Props) {
  const { locale: raw, city: slug } = await params;
  const city = CITY_PAGES.find((item) => item.slug === slug);
  if (!city || !hasLocale(routing.locales, raw)) return {};
  const locale: Locale = raw;
  const t = await getTranslations({ locale, namespace: "meta.cityPage" });
  const g = await getTranslations({ locale, namespace: "order.address.governorates" });
  const values = { city: g(city.key) };
  return pageMetadata({
    locale,
    path: `/zones/${city.slug}`,
    title: t("title", values),
    description: t("description", values),
  });
}

function CityOffers({ catalog, terms }: Pick<PublicCatalog, "catalog" | "terms">) {
  return (
    <ul className="grid gap-4 md:grid-cols-3">
      {OFFER_PAGES.map((page) => {
        const offer = catalog.offers.find((item) => item.code === page.code);
        return offer ? (
          <OfferCard key={page.slug} slug={page.slug} offer={offer} terms={terms} />
        ) : null;
      })}
    </ul>
  );
}

function OfferCard({
  slug,
  offer,
  terms,
}: {
  slug: string;
  offer: PublicCatalog["catalog"]["offers"][number];
  terms: PublicCatalog["terms"];
}) {
  const o = useTranslations("offers");
  const delay = useOfferDelay();
  const c = useTranslations("common");
  const s = useTranslations("order.service");
  return (
    <li>
      <Card className="flex h-full flex-col gap-1.5">
        <h3 className="text-h4">
          <Link href={`/services/${slug}`} className="underline underline-offset-2">
            {o(`${offer.code}.name`)}
          </Link>
        </h3>
        <p className="text-sm font-semibold">{delay(offer.code, terms)}</p>
        <p className="text-muted">{o(`${offer.code}.tagline`)}</p>
        <p className="mt-auto pt-2 text-sm font-medium">
          {offer.listed ? (
            <>
              {c("from")} <PriceValue millimes={offer.fromPriceMillimes} />
            </>
          ) : (
            s("notAvailable")
          )}
        </p>
      </Card>
    </li>
  );
}

/** City landing page (FE-08, D1): the three offers, the address check and the other cities. */
export default async function CityPage({ params }: Props) {
  const locale = await resolveLocale(params);
  const { city: slug } = await params;
  const city = CITY_PAGES.find((item) => item.slug === slug);
  if (!city) notFound();

  const t = await getTranslations("zones");
  const g = await getTranslations("order.address.governorates");
  const h = await getTranslations("home");
  const n = await getTranslations("nav");
  const c = await getTranslations("common");
  const name = g(city.key);
  const path = `/zones/${city.slug}`;
  const crumbs = [
    { name: c("home"), path: "" },
    { name: t("title"), path: "/zones" },
    { name, path },
  ];

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(
            buildCityJsonLd({
              siteUrl: SITE_URL,
              locale,
              path,
              name: t("city.title", { city: name }),
              city: name,
              crumbs,
            }),
          ),
        }}
      />
      <Breadcrumb items={crumbs.map((item) => ({ name: item.name, href: item.path || "/" }))} />
      <PageHero title={t("city.title", { city: name })} lead={h("hero.subtitle")} />
      <Section compact>
        <Container className="flex flex-col gap-6">
          <h2 className="text-d3">{t("city.offersTitle")}</h2>
          <CatalogView
            locale={locale}
            render={({ catalog, terms }) => <CityOffers catalog={catalog} terms={terms} />}
          />
          <div>
            <Button as={Link} href="/commander">
              {n("order")}
            </Button>
          </div>
        </Container>
      </Section>
      <Section compact>
        <Container className="flex flex-col gap-6">
          <h2 className="text-d3">{h("coverage.title")}</h2>
          <ZoneCheckForm />
        </Container>
      </Section>
      <Section compact>
        <Container className="flex flex-col gap-3">
          <h2 className="text-h4">{t("city.otherCities")}</h2>
          <CityLinks label={t("city.otherCities")} exclude={city.slug} />
        </Container>
      </Section>
    </>
  );
}
