import { Suspense } from "react";
import { DispatchScreen } from "@/components/dispatch/dispatch-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A06 (BO-06, BO-07, DR07): the dispatch queue and the drivers of one order. The filters are read from the address in the browser. */
export default async function DispatchPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <DispatchScreen />
    </Suspense>
  );
}
