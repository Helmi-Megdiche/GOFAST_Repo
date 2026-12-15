import { Suspense } from "react";
import { OrdersScreen } from "@/components/orders/orders-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A02 (BO-03): the orders. The filters are read from the address in the browser, once the session is known. */
export default async function OrdersPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <OrdersScreen />
    </Suspense>
  );
}
