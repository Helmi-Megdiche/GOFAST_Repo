import { Suspense } from "react";
import { ParcelsScreen } from "@/components/parcels/parcels-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A08 (BO-08, DR09, DR10): parcels and returns. A static route, so it wins over the placeholder of `[section]`. The tab is in the address. */
export default async function ParcelsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <ParcelsScreen />
    </Suspense>
  );
}
