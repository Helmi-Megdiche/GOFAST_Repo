import { Suspense } from "react";
import { DocumentsScreen } from "@/components/documents/documents-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A28 (GES-02, DR31): the documents. The chip and the search are read from the address in the browser. */
export default async function DocumentsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <DocumentsScreen />
    </Suspense>
  );
}
