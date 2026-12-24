import { ResultsReportScreen } from "@/components/reports/reports-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A29 (BO-17): the successes and failures report. */
export default async function ResultsReportPage({ params }: PageParams) {
  await resolveLocale(params);
  return <ResultsReportScreen />;
}
