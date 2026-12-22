import { NewGridScreen } from "@/components/pricing/new-grid-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A25 (GES-01, DR15): prepare a price grid. */
export default async function NewPriceGridPage({ params }: PageParams) {
  await resolveLocale(params);
  return <NewGridScreen />;
}
