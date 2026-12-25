import { ImportScreen } from "@/components/bank/import-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** FIN-11 (YB2): import a bank statement. */
export default async function ImportStatementPage({ params }: PageParams) {
  await resolveLocale(params);
  return <ImportScreen />;
}
