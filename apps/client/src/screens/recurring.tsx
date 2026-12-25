import { useTranslations } from "use-intl";
import { RecurringList } from "@/components/recurring/recurring-list";
import { RecurringNew } from "@/components/recurring/recurring-new";
import { Page, PADDED } from "~/components/page";

/** CMD-11 in the app: the website's recurring order screens. */
export function RecurringScreen() {
  const t = useTranslations("recurring.list");
  return (
    <Page title={t("title")} className={PADDED}>
      <RecurringList space="customer" inApp />
    </Page>
  );
}

export function RecurringNewScreen() {
  const t = useTranslations("recurring.new");
  return (
    <Page title={t("title")} className={PADDED}>
      <RecurringNew space="customer" inApp />
    </Page>
  );
}
