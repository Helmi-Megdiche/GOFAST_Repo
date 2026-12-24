import { useLocale, useTranslations } from "use-intl";
import { Button, Card, Logo } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { useSession } from "@/lib/data/use-session";
import { Heading } from "~/components/heading";
import { useStatusBarOnNavy } from "~/lib/status-bar";
import { useName } from "~/lib/use-name";

/** AC05, the base of it. Ordering and tracking replace the card of a signed-in person in XC11. */
export function HomeScreen() {
  const t = useTranslations("clientApp.home");
  const words = useTranslations();
  const locale = useLocale();
  const session = useSession();
  const first = useName(session).split(/\s+/)[0] ?? "";
  useStatusBarOnNavy();
  return (
    <>
      <header
        key={locale}
        className="flex flex-col gap-4 bg-inverse px-4 pt-[calc(1rem+var(--inset-top))] pb-8 text-on-inverse"
      >
        <Logo variant="on-dark" alt={words("driverApp.logoAlt")} className="h-9 self-start" />
        <Heading className="font-display text-2xl font-bold">
          {first ? t("greetingName", { name: first }) : t("greeting")}
        </Heading>
      </header>
      <div className="flex flex-col gap-4 px-4 py-4">
        {session ? (
          <Card className="text-sm">{t("soon")}</Card>
        ) : (
          <Card className="flex flex-col gap-4">
            <p>{t("signedOut")}</p>
            <Button as={Link} href="/connexion" size="lg" fullWidth>
              {words("auth.signIn.submit")}
            </Button>
          </Card>
        )}
      </div>
    </>
  );
}
