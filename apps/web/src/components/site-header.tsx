import { useTranslations } from "next-intl";
import { Button, Container, Logo } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { HeaderAccountLink } from "./header-account-link";
import { SignOutButton } from "./account/sign-out-button";
import { SpaceNav } from "./account/space-nav";
import { HeaderNav } from "./header-nav";
import { LocaleSwitcher } from "./locale-switcher";
import { MobileMenu } from "./mobile-menu";
import { ThemeToggle } from "./theme-toggle";

/**
 * Navy header: logo, five links, language choice, "Connexion" (or "Mon compte" when signed in) and "Commander".
 * Below 1100 px (in rem, like the breakpoints of the theme: larger with a larger text) the links and buttons move into the mobile menu.
 * `space` (WD1): in a signed-in space the site's links leave. A customer has the pages of the account there and
 * the sign-out (C01); a merchant has them beside the page.
 */
export function SiteHeader({ space }: { space?: "customer" | "merchant" }) {
  const t = useTranslations("nav");

  return (
    <header
      data-inverse
      className="relative bg-inverse text-on-inverse shadow-[inset_0_-1px_0_var(--fg-inverse-edge)]"
    >
      <Container className="flex items-center gap-4 py-2 min-[68.75rem]:gap-3 min-[68.75rem]:py-3.5">
        <Link href="/" className="shrink-0 rounded-sm">
          <Logo variant="on-dark" className="h-[30px] min-[68.75rem]:h-[32px] lg:h-[42px]" />
        </Link>
        {space === "customer" ? (
          <SpaceNav
            kind="customer"
            look="header"
            className="hidden min-w-0 flex-1 min-[68.75rem]:block"
          />
        ) : space ? (
          <div className="flex-1 max-[68.75rem]:hidden" />
        ) : (
          <HeaderNav className="hidden min-w-0 flex-1 min-[68.75rem]:block" />
        )}
        <div className="hidden items-center gap-2 min-[68.75rem]:flex">
          <ThemeToggle compact />
          <LocaleSwitcher variant="on-dark" />
          {space === "customer" ? <SignOutButton inHeader /> : null}
          {/* compact from 1100 px (burger menu below), the mockup size (h-11, 16 px text) from 1200 px */}
          {space ? null : (
            <HeaderAccountLink
              size="sm"
              className="text-sm lg:h-11 lg:rounded-md lg:px-4 lg:text-md"
            />
          )}
          <Button
            as={Link}
            href="/commander"
            size="sm"
            className="text-sm lg:h-11 lg:rounded-md lg:px-4 lg:text-md"
          >
            {t("order")}
          </Button>
        </div>
        <MobileMenu />
      </Container>
    </header>
  );
}
