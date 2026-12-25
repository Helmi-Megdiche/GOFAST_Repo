import { Suspense } from "react";
import { CampaignsScreen } from "@/components/campaigns/campaigns-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A34 (BO-18): the SMS and e-mail campaigns. */
export default async function CampaignsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <CampaignsScreen />
    </Suspense>
  );
}
