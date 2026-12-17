import { PhoneOrderScreen } from "@/components/orders/phone-order-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A04 (BO-04, DR04): an order taken by phone. The screen checks the role (DR04) once the session is known. */
export default async function PhoneOrderPage({ params }: PageParams) {
  await resolveLocale(params);
  return <PhoneOrderScreen />;
}
