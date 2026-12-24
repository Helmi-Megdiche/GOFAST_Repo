import { useParams } from "react-router";
import { LegalDocument } from "@/components/legal/legal-document";
import { LEGAL_DOCS } from "@/lib/seo-routes";
import { SCREEN, ScreenHeader } from "~/components/screen-header";
import { NotFoundScreen } from "./not-found";

/** The website's legal documents. Its document list wraps as chips here, with 48 px targets. */
export function LegalScreen() {
  const { doc: slug } = useParams();
  const doc = LEGAL_DOCS.find((item) => item.slug === slug);
  if (!doc) return <NotFoundScreen />;
  return (
    <div className={SCREEN}>
      <ScreenHeader />
      <main
        key={doc.slug}
        id="main"
        className="flex flex-col gap-6 px-4 pb-[calc(1.5rem+var(--inset-bottom))] [&_article_h1]:text-2xl [&_nav]:flex-row [&_nav]:flex-wrap [&_nav]:gap-2 [&_nav_a]:h-12"
      >
        <LegalDocument doc={doc} />
      </main>
    </div>
  );
}
