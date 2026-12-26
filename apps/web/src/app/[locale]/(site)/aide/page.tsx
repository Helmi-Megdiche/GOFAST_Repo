import { connection } from "next/server";
import { HelpCenter } from "@/components/help/help-center";
import { usesApi } from "@/lib/api/domains";
import { getFaq } from "@/lib/data/faq";
import { readPublicCatalog } from "@/lib/data/public-catalog";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/aide", "help");

/** Help and FAQ (FE-05, W06-Aide). */
export default async function HelpPage({ params }: PageParams) {
  const locale = await resolveLocale(params);
  const faq = await getFaq();
  // The answers' times come from the catalog (GH-164): on the API it is read for each view, never at build, and not waited for.
  if (usesApi("pricing")) await connection();
  const read = readPublicCatalog({ locale }).then((found) => found.terms);
  return <HelpCenter faq={faq} terms={usesApi("pricing") ? read : await read} />;
}
