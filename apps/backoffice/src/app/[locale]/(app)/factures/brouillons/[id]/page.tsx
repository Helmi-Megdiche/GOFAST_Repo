import { DraftDetailScreen } from "@/components/invoices/draft-detail-screen";
import { resolveLocale } from "@/lib/page";

/** FIN-02: one monthly invoice draft. The id is read in the browser by the screen; an id that is not a uuid is "not found". */
export default async function InvoiceDraftPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <DraftDetailScreen id={id} />;
}
