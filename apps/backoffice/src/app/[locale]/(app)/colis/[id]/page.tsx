import { ParcelScreen } from "@/components/parcels/parcel-screen";
import { resolveLocale } from "@/lib/page";

/** BO-08 (DR09 to DR11): one parcel, the page a scan opens. The id is read in the browser; an unknown one is "not found". */
export default async function ParcelPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <ParcelScreen key={id} id={id} />;
}
