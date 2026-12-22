import { Suspense } from "react";
import { ContractsScreen } from "@/components/merchants/contracts-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A25 (R104): the merchant contracts. The status chip is read from the address in the browser. */
export default async function ContractsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <ContractsScreen />
    </Suspense>
  );
}
