import { useTranslations } from "next-intl";
import { EmailScreen } from "@/components/account/email-screen";
import { FeatureGate } from "@/components/account/feature-gate";
import { RequireSession } from "@/components/account/require-session";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/email", "accountEmail", { noindex: true });

/** ESP-01, R101: the person's own e-mail, for every member of a company. It signs in once it is confirmed (SEC4). */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("emailScreen");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="merchant">
        <FeatureGate feature="email">
          <EmailScreen />
        </FeatureGate>
      </RequireSession>
    </>
  );
}
