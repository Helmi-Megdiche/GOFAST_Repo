import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import type { Locale } from "@fastgo/i18n";
import { Button, Container, Section } from "@fastgo/ui";
import { Breadcrumb } from "@/components/breadcrumb";
import { PageHero } from "@/components/page-hero";
import { CatalogView } from "@/components/services/catalog-view";
import { ForbiddenNotice } from "@/components/services/forbidden-notice";
import { OfferDetailCard } from "@/components/services/offer-detail-card";
import { CityLinks } from "@/components/zones/city-links";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { buildOfferJsonLd, serializeJsonLd } from "@/lib/json-ld";
import { resolveLocale } from "@/lib/page";
import { SITE_URL, pageMetadata } from "@/lib/seo";
import { CITY_PAGES, OFFER_PAGES } from "@/lib/seo-routes";

// Unknown offers are a 404, not an empty page.
export const dynamicParams = false;

type Props = { params: Promise<{ locale: string; offer: string }> };

export function generateStaticParams() {
  return routing.locales.flatMap((locale) =>
    OFFER_PAGES.map((offer) => ({ locale, offer: offer.slug })),
  );
}

export async function generateMetadata({ params }: Props) {
  const { locale: raw, offer: slug } = await params;
  const offer = OFFER_PAGES.find((item) => item.slug === slug);
  if (!offer || !hasLocale(routing.locales, raw)) return {};
  const locale: Locale = raw;
  const t = await getTranslations({ locale, namespace: "meta.offerPage" });
  const o = await getTranslations({ locale, namespace: "offers" });
  const values = { offer: o(`${offer.code}.name`), tagline: o(`${offer.code}.tagline`) };
  return pageMetadata({
    locale,
    path: `/services/${offer.slug}`,
    title: t("title", values),
    description: t("description", values),
  });
}

/** Offer landing page (FE-08, FE-02): one offer's rows, the cities and the order button. */
export default async function OfferPage({ params }: Props) {
  const locale = await resolveLocale(params);
  const { offer: slug } = await params;
  const page = OFFER_PAGES.find((item) => item.slug === slug);
  if (!page) notFound();

  const t = await getTranslations("services");
  const o = await getTranslations("offers");
  const z = await getTranslations("zones");
  const g = await getTranslations("order.address.governorates");
  const n = await getTranslations("nav");
  const c = await getTranslations("common");
  const name = o(`${page.code}.name`);
  const tagline = o(`${page.code}.tagline`);
  const path = `/services/${page.slug}`;
  const crumbs = [
    { name: c("home"), path: "" },
    { name: n("services"), path: "/services" },
    { name, path },
  ];

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(
            buildOfferJsonLd({
              siteUrl: SITE_URL,
              locale,
              path,
              name,
              description: tagline,
              cities: CITY_PAGES.map((city) => g(city.key)),
              crumbs,
            }),
          ),
        }}
      />
      <Breadcrumb items={crumbs.map((item) => ({ name: item.name, href: item.path || "/" }))} />
      <PageHero eyebrow={t("eyebrow")} title={name} lead={tagline} />
      <Section compact>
        <Container className="flex flex-col gap-6">
          <CatalogView
            locale={locale}
            render={({ catalog, terms, unavailable }) => {
              const offer = catalog.offers.find((item) => item.code === page.code);
              return offer ? (
                <OfferDetailCard offer={offer} terms={terms} unavailable={unavailable} />
              ) : null;
            }}
          />
          <div>
            <Button as={Link} href="/commander">
              {n("order")}
            </Button>
          </div>
          {/* The same cached catalog read as the table above. */}
          <CatalogView
            locale={locale}
            quiet
            render={({ catalog }) => <ForbiddenNotice objects={catalog.forbiddenObjects} />}
          />
        </Container>
      </Section>
      <Section compact>
        <Container className="flex flex-col gap-3">
          <h2 className="text-h4">{z("cities")}</h2>
          <CityLinks label={z("cities")} />
        </Container>
      </Section>
    </>
  );
}
