import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Container, Logo } from "@fastgo/ui";
import { ManageCookies } from "@/components/analytics/manage-cookies";
import { MotionToggle } from "@/components/motion-toggle";
import { Link } from "@/i18n/navigation";
import { ANALYTICS_ON } from "@/lib/analytics/matomo";

type FooterLink = { href: string; label: string };

function Column({
  title,
  links,
  extra,
}: {
  title: string;
  links: FooterLink[];
  extra?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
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

const LINE_LINK = "inline-flex min-h-11 items-center text-muted hover:underline";

const LEGAL = [
  { href: "/legal/cgv", key: "terms" },
  { href: "/legal/confidentialite", key: "privacy" },
  { href: "/fermer-mon-compte", key: "closeAccount" },
  { href: "/legal/mentions-legales", key: "notice" },
] as const;

/** Logo and tagline, three link columns, then the contact line (placeholders until GOFAST sends them). */
export function SiteFooter() {
  const t = useTranslations("footer");
  const p = useTranslations("placeholders");

  return (
    <footer data-inverse className="bg-inverse-deep text-on-inverse">
      <Container className="flex flex-col gap-10 py-12">
        <div className="grid gap-8 sm:grid-cols-2 md:grid-cols-4">
          <div className="flex flex-col gap-3">
            <Link href="/" className="w-fit rounded-sm">
              <Logo variant="on-dark" className="h-[34px]" />
            </Link>
            <p className="max-w-[260px] text-sm text-on-inverse-muted">{t("tagline")}</p>
          </div>
          <Column
            title={t("servicesTitle")}
            links={[
              { href: "/services", label: t("offers") },
              { href: "/zones", label: t("zones") },
              { href: "/commercants", label: t("merchants") },
            ]}
          />
          <Column
            title={t("helpTitle")}
            links={[
              { href: "/aide", label: t("faq") },
              { href: "/contact", label: t("contact") },
              { href: "/livreur", label: t("driver") },
            ]}
          />
          <Column
            title={t("legalTitle")}
            links={LEGAL.map(({ href, key }) => ({ href, label: t(key) }))}
            extra={
              ANALYTICS_ON ? (
                <li>
                  <ManageCookies />
                </li>
              ) : undefined
            }
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-inverse-line pt-6 text-xs text-on-inverse-muted">
          <p>
            {p("phone")} · {p("email")} · {p("address")}
          </p>
          <MotionToggle />
        </div>
      </Container>
    </footer>
  );
}

/** WD5, L3: one line at the end of a signed-in space. The help is in the phone's menu already. */
export function SpaceFooter() {
  const t = useTranslations("footer");
  return (
    <footer className="border-t border-line bg-surface text-xs text-muted">
      <Container className="flex flex-wrap items-center justify-between gap-x-6 py-1">
        <MotionToggle />
        <ul className="flex flex-wrap gap-x-5">
          <li className="max-md:hidden">
            <Link href="/aide" className={LINE_LINK}>
              {t("faq")}
            </Link>
          </li>
          <li>
            <Link href="/contact" className={LINE_LINK}>
              {t("contact")}
            </Link>
          </li>
          {LEGAL.map(({ href, key }) => (
            <li key={key}>
              <Link href={href} className={LINE_LINK}>
                {t(key)}
              </Link>
            </li>
          ))}
          {ANALYTICS_ON ? (
            <li>
              <ManageCookies className={LINE_LINK} />
            </li>
          ) : null}
        </ul>
      </Container>
    </footer>
  );
}
