import { Suspense } from "react";
import { IncidentsScreen } from "@/components/incidents/incidents-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A09 (BO-08, BO-09, DR09 to DR11): the incidents. A static route, so it wins over the placeholder of `[section]`. The tab is read from the address. */
export default async function IncidentsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <IncidentsScreen />
    </Suspense>
  );
}
