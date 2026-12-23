import { WeeklyControlScreen } from "@/components/weekly-control/weekly-control-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** R706, T46: the weekly control of management. No mockup: it follows A30 and A22. */
export default async function WeeklyControlPage({ params }: PageParams) {
  await resolveLocale(params);
  return <WeeklyControlScreen />;
}
