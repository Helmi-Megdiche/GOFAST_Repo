import { TicketScreen } from "@/components/claims/ticket-screen";
import { resolveLocale } from "@/lib/page";

/** A16 (BO-12, R801-R804): one claim. The reference is read in the browser; an unknown one is "not found". */
export default async function ClaimPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <TicketScreen id={id} />;
}
