import { useTranslations } from "next-intl";
import { Container, Icon } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

export type Crumb = { name: string; href: string };

/** Trail of a landing page (FE-08). The last item is the current page; every name comes translated. */
export function Breadcrumb({ items }: { items: Crumb[] }) {
  const t = useTranslations("common");
  return (
    <nav aria-label={t("breadcrumb")} className="border-b border-row-line py-3 text-sm">
      <Container>
        <ol className="flex flex-wrap items-center gap-2 text-muted">
          {items.map((item, index) => {
            const last = index === items.length - 1;
            return (
              <li key={item.href} className="flex items-center gap-2">
                {last ? (
                  <span aria-current="page" className="font-semibold text-ink">
                    {item.name}
                  </span>
                ) : (
                  <>
                    <Link href={item.href} className="underline underline-offset-2">
                      {item.name}
                    </Link>
                    <Icon name="cr" size="sm" />
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </Container>
    </nav>
  );
}
