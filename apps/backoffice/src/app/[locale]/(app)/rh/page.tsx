import { HrScreen } from "@/components/hr/hr-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A26 (GES-06, DR36): the HR files, leave and clocking. Read by Direction and RH. */
export default async function HrPage({ params }: PageParams) {
  await resolveLocale(params);
  return <HrScreen />;
}
