import { QuoteScreen } from "@/components/quotes/quote-screen";
import { resolveLocale } from "@/lib/page";

/** A25 (GES-10, DR14): one merchant quote. */
export default async function QuotePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <QuoteScreen id={id} />;
}
