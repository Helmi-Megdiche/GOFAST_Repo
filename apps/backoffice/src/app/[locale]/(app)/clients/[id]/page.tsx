import { Suspense } from "react";
import { ClientScreen } from "@/components/merchants/client-screen";
import { resolveLocale } from "@/lib/page";

/** A11 (BO-10): one customer, merchant or private. An unknown or malformed id is "not found". The tab is read from the address. */
export default async function ClientPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { id } = await params;
  await resolveLocale(params);
  return (
    <Suspense>
      <ClientScreen id={id} />
    </Suspense>
  );
}
