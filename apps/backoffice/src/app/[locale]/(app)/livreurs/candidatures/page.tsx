import { Suspense } from "react";
import { ApplicationsScreen } from "@/components/driver-applications/applications-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A14 (BO-11, DR19): the driver applications. A static segment, so it wins over `[id]`. The tab is read from the address. */
export default async function ApplicationsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <ApplicationsScreen />
    </Suspense>
  );
}
