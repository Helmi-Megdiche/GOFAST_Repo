import { ToConfirmScreen } from "@/components/orders/to-confirm-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A05 (BO-03, DR05): the orders that wait for an agent. */
export default async function ToConfirmPage({ params }: PageParams) {
  await resolveLocale(params);
  return <ToConfirmScreen />;
}
