import { Suspense } from "react";
import { RoundsScreen } from "@/components/rounds/rounds-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A07 (BO-15, DR07): the ordered rounds. A static route, so it wins over the placeholder of `[section]`. */
export default async function RoundsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <RoundsScreen />
    </Suspense>
  );
}
