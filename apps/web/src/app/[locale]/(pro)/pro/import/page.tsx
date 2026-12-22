import { ImportScreen } from "@/components/pro/import-screen";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/import", "proImport", { noindex: true });

/** P02 and P03 (PRO-02): import orders from a file. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <ImportScreen />;
}
