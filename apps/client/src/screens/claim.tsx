import { useParams } from "react-router";
import { useTranslations } from "use-intl";
import { preparePhoto } from "@fastgo/native/photo";
import { AppFrameProvider } from "@/components/account/app-frame";
import { ClaimDetailView } from "@/components/account/claim-detail";
import { ClaimNew } from "@/components/account/claim-new";
import { Page, PADDED } from "~/components/page";

const FRAME = { preparePhoto };

/** C07 in the app: the website's claim form. */
export function ClaimNewScreen() {
  const t = useTranslations("claims.new");
  return (
    <Page title={t("title")} className={PADDED}>
      <AppFrameProvider value={FRAME}>
        <ClaimNew space="customer" />
      </AppFrameProvider>
    </Page>
  );
}

export function ClaimScreen() {
  const t = useTranslations("claims.list");
  const { ref = "" } = useParams();
  return (
    <Page title={t("title")} className={PADDED}>
      <AppFrameProvider value={FRAME}>
        <ClaimDetailView key={ref} reference={ref} space="customer" />
      </AppFrameProvider>
    </Page>
  );
}
