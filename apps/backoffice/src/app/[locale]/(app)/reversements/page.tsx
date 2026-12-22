import { Suspense } from "react";
import { PayoutsScreen } from "@/components/merchants/payouts-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A23 (FIN-08): the weekly COD payouts. */
export default async function PayoutsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <PayoutsScreen />
    </Suspense>
  );
}
