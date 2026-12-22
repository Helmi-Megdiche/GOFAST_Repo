import { Suspense } from "react";
import { QueueScreen } from "@/components/claims/queue-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A15 (BO-12, DR21): the claims queue. */
export default async function ClaimsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <QueueScreen />
    </Suspense>
  );
}
