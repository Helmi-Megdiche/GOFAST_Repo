import { DriverScreen } from "@/components/drivers/driver-screen";
import { resolveLocale } from "@/lib/page";

/** A13 (BO-11, DR19, DR20): one driver's profile. The id is read in the browser by the screen; an id that is not a uuid is "not found". */
export default async function DriverPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <DriverScreen id={id} />;
}
