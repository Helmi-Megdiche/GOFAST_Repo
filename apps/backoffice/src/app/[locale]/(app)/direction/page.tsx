import { IndicatorsScreen } from "@/components/indicators/indicators-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A30 (GES-04): the indicators of a month. The margin, targets, charts and export of the mockup are not in GES-04. */
export default async function DirectionPage({ params }: PageParams) {
  await resolveLocale(params);
  return <IndicatorsScreen />;
}
