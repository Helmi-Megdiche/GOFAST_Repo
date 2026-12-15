import { OrderDetailScreen } from "@/components/orders/order-detail-screen";
import { resolveLocale } from "@/lib/page";

/** A03 (BO-03): one order. The id is read in the browser by the screen; an id that is not a uuid is "not found". */
export default async function OrderPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <OrderDetailScreen id={id} />;
}
