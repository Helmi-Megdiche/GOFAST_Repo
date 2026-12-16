import { Suspense } from "react";
import { CashScreen } from "@/components/cash/cash-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A22 (FIN-06): the cash desks. The filters are read from the address in the browser, once the session is known. */
export default async function CashPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <CashScreen />
    </Suspense>
  );
}
