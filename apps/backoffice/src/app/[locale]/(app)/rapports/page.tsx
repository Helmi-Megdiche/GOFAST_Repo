import { ReportsScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the orders report. The other reports of the mockup, Excel and PDF are L2. */
export default async function ReportsPage({ params }: PageParams) {
  await resolveLocale(params);
  return <ReportsScreen />;
}
