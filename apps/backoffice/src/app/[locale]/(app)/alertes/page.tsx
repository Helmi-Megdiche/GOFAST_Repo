import { Suspense } from "react";
import { AlertsScreen } from "@/components/alerts/alerts-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** RA7 (BO-01, R407): the kept alerts of the person's role. The filters are read from the address in the browser. */
export default async function AlertsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <AlertsScreen />
    </Suspense>
  );
}
