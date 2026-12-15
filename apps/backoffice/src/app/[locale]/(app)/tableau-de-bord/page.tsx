import { Suspense } from "react";
import { DashboardScreen } from "@/components/dashboard/dashboard-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A01 (BO-01, DR01): the dashboard. The period is read from the address in the browser, once the session is known. */
export default async function DashboardPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <DashboardScreen />
    </Suspense>
  );
}
