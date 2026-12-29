import { useTranslations } from "next-intl";
import { Container, Logo } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { LocaleMenu } from "../locale-menu";
import { LocaleSwitcher } from "../locale-switcher";
import { ThemeToggle } from "../theme-toggle";

/**
 * Order flow chrome (decision 1): logo, language choice and "Enregistrer et quitter". No site nav,
 * no footer, no light or dark button on a phone (no room; the site menu has it). The draft is saved on every change, so leaving keeps it.
 */
export function CmdHeader() {
  const t = useTranslations("cmd");
  return (
    <header
      data-inverse
      className="bg-inverse text-on-inverse shadow-[inset_0_-1px_0_var(--fg-inverse-edge)]"
    >
      <Container className="flex items-center justify-between gap-2 py-2 sm:gap-3 sm:py-3">
        <Link href="/" aria-label={t("homeLabel")} className="shrink-0 rounded-sm">
          <Logo variant="on-dark" alt="" className="h-[24px] sm:h-[36px]" />
        </Link>
        <div className="flex min-w-0 items-center gap-2 sm:gap-5">
          <span className="hidden sm:contents">
            <ThemeToggle />
          </span>
          <div className="max-sm:hidden">
            <LocaleSwitcher variant="on-dark" />
          </div>
          <div className="sm:hidden">
            <LocaleMenu />
          </div>
          <Link
            href="/"
            className="min-w-0 text-end text-xs leading-tight font-medium text-on-inverse underline-offset-4 hover:underline sm:text-sm"
          >
            {t("saveAndQuit")}
          </Link>
        </div>
      </Container>
    </header>
  );
}
