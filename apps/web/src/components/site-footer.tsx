import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { cn, Container, Logo } from "@fastgo/ui";
import { ManageCookies } from "@/components/analytics/manage-cookies";
import { MotionToggle } from "@/components/motion-toggle";
import { Link } from "@/i18n/navigation";
import { ANALYTICS_ON } from "@/lib/analytics/matomo";

type FooterLink = { href: string; label: string };

function Column({
  title,
  links,
  extra,
  className,
}: {
  className?: string | false;
  title: string;
  links: FooterLink[];
  extra?: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <h2 className="text-sm font-semibold text-on-inverse">{title}</h2>
      <ul className="flex flex-col gap-2 text-sm">
        {links.map((link) => (
          <li key={link.href}>
            <Link href={link.href} className="text-on-inverse-muted no-underline hover:underline">
              {link.label}
            </Link>
          </li>
        ))}
        {extra}
      </ul>
    </div>
  );
}

/**
 * Logo and tagline, three link columns, then the contact line (placeholders until GOFAST sends them).
 * `slim`: in a signed-in space, a phone shows the legal links and the motion control alone (L3).
 */
export function SiteFooter({ slim = false }: { slim?: boolean }) {
  const t = useTranslations("footer");
  const p = useTranslations("placeholders");
  const folded = slim && "max-md:hidden";

  return (
    <footer data-inverse className="bg-inverse-deep text-on-inverse">
      <Container className={cn("flex flex-col gap-10 py-12", slim && "max-md:gap-0 max-md:py-2")}>
        <div className="grid gap-8 sm:grid-cols-2 md:grid-cols-4">
          <div className={cn("flex flex-col gap-3", folded)}>
            <Link href="/" className="w-fit rounded-sm">
              <Logo variant="on-dark" className="h-[34px]" />
            </Link>
            <p className="max-w-[260px] text-sm text-on-inverse-muted">{t("tagline")}</p>
          </div>
          <Column
            className={folded}
            title={t("servicesTitle")}
            links={[
              { href: "/services", label: t("offers") },
              { href: "/zones", label: t("zones") },
              { href: "/commercants", label: t("merchants") },
            ]}
          />
          <Column
            className={folded}
            title={t("helpTitle")}
            links={[
              { href: "/aide", label: t("faq") },
              { href: "/contact", label: t("contact") },
              { href: "/livreur", label: t("driver") },
            ]}
          />
          <Column
            className={
              slim &&
              "max-md:[&_h2]:hidden max-md:[&_ul]:flex-row max-md:[&_ul]:flex-wrap max-md:[&_ul]:gap-x-4 max-md:[&_ul]:gap-y-0 max-md:[&_a]:py-3 max-md:[&_li]:flex max-md:[&_li]:min-h-11 max-md:[&_li]:items-center"
            }
            title={t("legalTitle")}
            links={[
              { href: "/legal/cgv", label: t("terms") },
              { href: "/legal/confidentialite", label: t("privacy") },
              { href: "/fermer-mon-compte", label: t("closeAccount") },
              { href: "/legal/mentions-legales", label: t("notice") },
            ]}
            extra={
              ANALYTICS_ON ? (
                <li>
                  <ManageCookies />
                </li>
              ) : undefined
            }
          />
        </div>
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-inverse-line pt-6 text-xs text-on-inverse-muted",
            slim && "max-md:border-0 max-md:pt-0",
          )}
        >
          <p className={cn(folded)}>
            {p("phone")} · {p("email")} · {p("address")}
          </p>
          <MotionToggle />
        </div>
      </Container>
    </footer>
  );
}
