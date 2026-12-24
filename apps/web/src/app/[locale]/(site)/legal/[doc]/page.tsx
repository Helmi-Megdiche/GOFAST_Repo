import { notFound } from "next/navigation";
import { Container, Section } from "@fastgo/ui";
import { LegalDocument } from "@/components/legal/legal-document";
import { routing } from "@/i18n/routing";
import { resolveLocale } from "@/lib/page";
import { pageMetadata } from "@/lib/seo";
import { LEGAL_DOCS } from "@/lib/seo-routes";

// Unknown documents are a 404, not an empty page.
export const dynamicParams = false;

const DOCS = LEGAL_DOCS;

type Props = { params: Promise<{ locale: string; doc: string }> };

export function generateStaticParams() {
  return routing.locales.flatMap((locale) => DOCS.map((doc) => ({ locale, doc: doc.slug })));
}

export async function generateMetadata({ params }: Props) {
  const { locale, doc: slug } = await params;
  const doc = DOCS.find((item) => item.slug === slug);
  if (!doc || !routing.locales.includes(locale as (typeof routing.locales)[number])) return {};
  return pageMetadata({
    locale: locale as (typeof routing.locales)[number],
    path: `/legal/${doc.slug}`,
    key: doc.key,
  });
}

export default async function LegalDocPage({ params }: Props) {
  await resolveLocale(params);
  const { doc: slug } = await params;
  const doc = DOCS.find((item) => item.slug === slug);
  if (!doc) notFound();

  return (
    <Section compact>
      <Container className="flex flex-col gap-8 md:flex-row">
        <LegalDocument doc={doc} />
      </Container>
    </Section>
  );
}
