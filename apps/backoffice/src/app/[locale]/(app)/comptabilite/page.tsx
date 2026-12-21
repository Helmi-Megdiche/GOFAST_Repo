import { AccountingScreen } from "@/components/accounting/accounting-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A24 (FIN-09): the accountant export. The journal, the general ledger and the trial balance are L2 (GES-05). */
export default async function AccountingPage({ params }: PageParams) {
  await resolveLocale(params);
  return <AccountingScreen />;
}
