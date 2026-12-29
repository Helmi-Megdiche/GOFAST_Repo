import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { SignOutButton } from "@/components/account/sign-out-button";
import { SpaceRows } from "@/components/account/space-rows";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/menu", "proMenu", { noindex: true });

/** L3: the last tab of the merchant's phone bar. The money first, then the parcels, then the company. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("account.nav");
  return (
    <>
      <h1 className="text-d2">{t("menu")}</h1>
      <RequireSession kind="merchant">
        <SpaceRows
          kind="merchant"
          groups={[
            ["cod", "invoices", "statements"],
            ["returns", "import", "labels", "points"],
            ["claims", "team", "api", "company"],
          ]}
        />
        <div className="md:hidden">
          <SignOutButton />
        </div>
      </RequireSession>
    </>
  );
}
