import { Suspense } from "react";
import { ZonesScreen } from "@/components/zones/zones-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A17 (BO-13, DR18): the delivery zones. The selected zone is read from the address in the browser. */
export default async function ZonesPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <ZonesScreen />
    </Suspense>
  );
}
