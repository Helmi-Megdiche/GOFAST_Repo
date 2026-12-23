import { useTranslations } from "next-intl";
import { Button, Icon } from "@fastgo/ui";
import { RequireSession } from "@/components/account/require-session";
import { CompanyTitle } from "@/components/pro/company-title";
import { HomeView } from "@/components/pro/home-view";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro", "pro", { noindex: true });

/** P01 (PRO-01, MER7): the home of the merchant space. */
export default async function ProPage({ params }: PageParams) {
  await resolveLocale(params);
  return <ProHome />;
}

function ProHome() {
  const h = useTranslations("merchantHome");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CompanyTitle />
        <div className="flex flex-wrap gap-3">
          <Button as={Link} href="/pro/import" variant="secondary">
            <Icon name="ul" />
            {h("importAction")}
          </Button>
          <Button as={Link} href="/commander">
            <Icon name="plus" />
            {h("newOrder")}
          </Button>
        </div>
      </div>
      <RequireSession kind="merchant">
        <HomeView />
      </RequireSession>
    </>
  );
}
