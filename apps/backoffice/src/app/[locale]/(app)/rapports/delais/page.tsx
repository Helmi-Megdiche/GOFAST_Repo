import { DelaysReportScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the delays report. */
export default async function DelaysReportPage({ params }: PageParams) {
  await resolveLocale(params);
  return <DelaysReportScreen />;
}
