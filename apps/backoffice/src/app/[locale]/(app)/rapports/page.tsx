import { OrdersReportScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the orders report, the first of the three reports. The others of the mockup, Excel and PDF are L2. */
export default async function ReportsPage({ params }: PageParams) {
  await resolveLocale(params);
  return <OrdersReportScreen />;
}
