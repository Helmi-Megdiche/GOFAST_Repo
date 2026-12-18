import { EditOrderScreen } from "@/components/orders/edit-order-screen";
import { resolveLocale } from "@/lib/page";

/** The edit screen (BO-04, DR06): change an order before pickup. The id is read in the browser by the screen; an id that is not a uuid is "not found". */
export default async function EditOrderPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <EditOrderScreen id={id} />;
}
