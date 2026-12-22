import { PayoutView } from "@/components/pro/payout-view";
import { localizedMetadata, resolveLocale } from "@/lib/page";

type Params = { params: Promise<{ locale: string; id: string }> };

export const generateMetadata = async ({ params }: Params) => {
  const { id } = await params;
  return localizedMetadata(params, `/pro/cod/${encodeURIComponent(id)}`, "proPayout", {
    noindex: true,
  });
};

/** P05 (PRO-04, R707): the statement of one payout. */
export default async function Page({ params }: Params) {
  await resolveLocale(params);
  const { id } = await params;
  return <PayoutView id={id} />;
}
