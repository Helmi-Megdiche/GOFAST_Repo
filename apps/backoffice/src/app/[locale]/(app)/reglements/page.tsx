import { Suspense } from "react";
import { PaymentsScreen } from "@/components/invoices/payments-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A21 (FIN-05, DR26): the payments, and the form to record one. The filters are read from the address in the browser. */
export default async function PaymentsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <PaymentsScreen />
    </Suspense>
  );
}
