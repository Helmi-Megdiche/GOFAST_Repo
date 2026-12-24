import { VehicleScreen } from "@/components/fleet/vehicle-screen";
import { resolveLocale } from "@/lib/page";

/** A27 (GES-03, DR19): one vehicle. The id is read in the browser by the screen; one that is not a vehicle is "not found". */
export default async function VehiclePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <VehicleScreen id={id} />;
}
