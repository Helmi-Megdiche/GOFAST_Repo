import { Suspense } from "react";
import { CustomersScreen } from "@/components/customers/customers-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A10 (BO-10, DR12): the customers, private and merchant. The chip and the search are read from the address in the browser. */
export default async function CustomersPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <CustomersScreen />
    </Suspense>
  );
}
