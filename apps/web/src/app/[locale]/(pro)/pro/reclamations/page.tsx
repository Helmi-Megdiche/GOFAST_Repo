import { useTranslations } from "next-intl";
import { ClaimsList, NewClaimButton } from "@/components/account/claims-list";
import { FeatureGate } from "@/components/account/feature-gate";
import { RequireSession } from "@/components/account/require-session";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/reclamations", "proClaims", { noindex: true });

/** C06 (ESP-06, RC2): the company's claims, every member's. */
export default async function ClaimsPage({ params }: PageParams) {
  await resolveLocale(params);
  return <Claims />;
}

function Claims() {
  const t = useTranslations("claims.list");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-d2">{t("title")}</h1>
        <NewClaimButton space="merchant" />
      </div>
      <RequireSession kind="merchant">
        <FeatureGate feature="claims">
          <ClaimsList space="merchant" />
        </FeatureGate>
      </RequireSession>
    </>
  );
}
