import { SatisfactionReportScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the satisfaction report. */
export default async function SatisfactionReportPage({ params }: PageParams) {
  await resolveLocale(params);
  return <SatisfactionReportScreen />;
}
