import { Suspense } from "react";
import { DriversScreen } from "@/components/drivers/drivers-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A12 (BO-11, DR19): the drivers. Read by Direction, Opérations, Logistique and Admin. The open or closed list is read from the address. */
export default async function DriversPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <DriversScreen />
    </Suspense>
  );
}
