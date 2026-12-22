import { ClientScreen } from "@/components/merchants/client-screen";
import { resolveLocale } from "@/lib/page";

/** A11 (BO-10): one merchant company. An unknown or malformed id is "not found". */
export default async function ClientPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return <ClientScreen id={id} />;
}
