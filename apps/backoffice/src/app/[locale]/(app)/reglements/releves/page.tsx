import { Suspense } from "react";
import { StatementsScreen } from "@/components/bank/statements-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** FIN-11 (YB2): the lines of the bank statements. The filters are read from the address in the browser. */
export default async function BankStatementsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <StatementsScreen />
    </Suspense>
  );
}
