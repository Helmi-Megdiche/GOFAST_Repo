import { InvoiceDetailScreen } from "@/components/invoices/invoice-detail-screen";
import { resolveLocale } from "@/lib/page";

/** A20 (FIN-01, FIN-04, FIN-05): one invoice. The id is read in the browser by the screen; an id that is not a uuid is "not found". */
export default async function InvoicePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <InvoiceDetailScreen id={id} />;
}
