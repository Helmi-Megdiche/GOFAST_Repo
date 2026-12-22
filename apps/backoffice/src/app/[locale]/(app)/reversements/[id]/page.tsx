import { StatementScreen } from "@/components/merchants/statement-screen";
import { resolveLocale } from "@/lib/page";

/** A23 (PRO-04): the statement of one payout. */
export default async function StatementPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <StatementScreen id={id} />;
}
