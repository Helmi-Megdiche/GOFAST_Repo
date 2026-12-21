import { Suspense } from "react";
import { InvoicesScreen } from "@/components/invoices/invoices-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A19 (FIN-04, FIN-07): the invoices. The filters are read from the address in the browser, once the session is known. */
export default async function InvoicesPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <InvoicesScreen />
    </Suspense>
  );
}
