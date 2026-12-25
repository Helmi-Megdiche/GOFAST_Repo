import { Suspense } from "react";
import { NewQuoteScreen } from "@/components/quotes/new-quote-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A25 (GES-10, DR15): prepare a merchant quote, from a quote request or not. */
export default async function NewQuotePage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <NewQuoteScreen />
    </Suspense>
  );
}
