import { useTranslations } from "next-intl";
import { Chip, ChipNav } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { LEGAL_DOCS } from "@/lib/seo-routes";

const CGV_SECTIONS = ["purpose", "cancellation", "liability", "data"] as const;

/** The legal documents (FE-05, W09-Legal), on the website and in the Android app (APP-01). Every text is [TEXTE] until GOFAST's legal adviser provides it. */
export function LegalDocument({ doc }: { doc: (typeof LEGAL_DOCS)[number] }) {
  const t = useTranslations("legal");
  const p = useTranslations("placeholders");

  return (
    <>
      <ChipNav label={t("nav")} className="md:w-60 md:shrink-0">
        {LEGAL_DOCS.map((item) => (
          <Chip
            key={item.slug}
            as={Link}
            href={`/legal/${item.slug}`}
            aria-current={item.slug === doc.slug ? "page" : undefined}
          >
            {t(`docs.${item.key}`)}
          </Chip>
        ))}
      </ChipNav>
      <article className="flex max-w-[720px] min-w-0 flex-1 flex-col gap-4">
        <h1 className="text-d2">{t(`titles.${doc.key}`)}</h1>
        <p className="text-sm text-muted">{t("note")}</p>
        {doc.key === "cgv" ? (
          CGV_SECTIONS.map((section) => (
            <section key={section} className="flex flex-col gap-1">
              <h2 className="text-h4">{t(`cgvSections.${section}`)}</h2>
              <p className="text-muted">{p("text")}</p>
            </section>
          ))
        ) : (
          <p className="text-muted">{p("text")}</p>
        )}
      </article>
    </>
  );
}
