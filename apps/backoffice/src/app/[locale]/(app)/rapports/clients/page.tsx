import { CustomersReportScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the customers report. */
export default async function CustomersReportPage({ params }: PageParams) {
  await resolveLocale(params);
  return <CustomersReportScreen />;
}
