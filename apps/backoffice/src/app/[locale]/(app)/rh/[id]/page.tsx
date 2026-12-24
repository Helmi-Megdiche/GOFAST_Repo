import { FileScreen } from "@/components/hr/file-screen";
import { resolveLocale } from "@/lib/page";

/** A26 (GES-06, DR36): one HR file. The id is read in the browser by the screen; one that is not a file is "not found". */
export default async function HrFilePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <FileScreen id={id} />;
}
