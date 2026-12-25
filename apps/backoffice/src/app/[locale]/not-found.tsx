import { useTranslations } from "next-intl";
import { Card, Logo } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

/** An address with no screen, in the reader's language (R901). Without it, Next shows its own page, in English only. */
export default function NotFound() {
  const t = useTranslations("backoffice.notFound");
  return (
    <main id="main" className="flex min-h-screen items-center justify-center bg-inverse-deep p-4">
      <Card className="flex w-full max-w-[420px] flex-col gap-4 p-6 sm:p-8">
        <Logo variant="on-light" className="h-10 w-auto self-start" />
        <h1 className="text-d3">{t("title")}</h1>
        <p className="text-muted">{t("body")}</p>
        <Link href="/" className="self-start font-medium text-orange-dark underline">
          {t("home")}
        </Link>
      </Card>
    </main>
  );
}
