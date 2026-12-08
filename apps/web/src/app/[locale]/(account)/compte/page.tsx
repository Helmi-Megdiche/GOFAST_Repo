import { useTranslations } from "next-intl";
import { Button } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { AccountHomeView } from "@/components/account/account-home";
import { RequireSession } from "@/components/account/require-session";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/compte", "account", { noindex: true });

/**
 * C01 (ESP-03). The server HTML is the h1 and a busy placeholder; the session lives in the browser,
 * so the guard and the data come after mount. Default destination after sign-in for a customer.
 */
export default async function AccountPage({ params }: PageParams) {
  await resolveLocale(params);
  return <AccountHome />;
}

function AccountHome() {
  const t = useTranslations("account.home");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      {/* No data in it: in the server HTML, before the guard answers. */}
      <Button as={Link} href="/commander" size="lg" className="self-start">
        {t("newDelivery")}
      </Button>
      <RequireSession kind="customer">
        <AccountHomeView />
      </RequireSession>
    </>
  );
}
