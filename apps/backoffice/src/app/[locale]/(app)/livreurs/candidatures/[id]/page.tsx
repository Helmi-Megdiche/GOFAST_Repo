import { ApplicationScreen } from "@/components/driver-applications/application-screen";
import { resolveLocale } from "@/lib/page";

/** A14 (BO-11, DR19): one driver application. The id is read by the screen; an id that is not a uuid is "not found". */
export default async function ApplicationPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <ApplicationScreen id={id} />;
}
