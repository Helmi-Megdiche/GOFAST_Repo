import { PurchasesScreen } from "@/components/purchases/purchases-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A35 (GES-10, DR02): the supplier purchases. No mockup: it follows the expenses of A27. */
export default async function PurchasesPage({ params }: PageParams) {
  await resolveLocale(params);
  return <PurchasesScreen />;
}
