import { DriversReportScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the drivers report. */
export default async function DriversReportPage({ params }: PageParams) {
  await resolveLocale(params);
  return <DriversReportScreen />;
}
