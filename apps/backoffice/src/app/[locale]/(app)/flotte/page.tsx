import { FleetScreen } from "@/components/fleet/fleet-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A27 (GES-03, DR19): the vehicles. Read by Direction, Opérations, Logistique and Admin. */
export default async function FleetPage({ params }: PageParams) {
  await resolveLocale(params);
  return <FleetScreen />;
}
