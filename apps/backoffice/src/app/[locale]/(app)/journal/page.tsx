import { Suspense } from "react";
import { AuditScreen } from "@/components/audit/audit-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A32 (DR35, R805). The filters are read from the address in the browser. */
export default async function AuditPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <AuditScreen />
    </Suspense>
  );
}
