import { useTranslations } from "next-intl";
import { Button, Icon } from "@fastgo/ui";
import { RequireSession } from "@/components/account/require-session";
import { ApiKeysView } from "@/components/pro/api-keys-view";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/api", "proApi", { noindex: true });

/** P08 (PRO-07): the API keys of the shop and the test environment. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("apiKeys");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 id="api-title" tabIndex={-1} className="text-d2 outline-none">
          {t("title")}
        </h1>
        <Button as={Link} href="/pro/api/documentation" variant="ghost">
          <Icon name="file" />
          {t("documentation")}
        </Button>
      </div>
      <RequireSession kind="merchant">
        <ApiKeysView />
      </RequireSession>
    </>
  );
}
