import { useTranslations } from "use-intl";
import { AddressBookView } from "@/components/account/address-book-view";
import { Page } from "~/components/page";
import { setBackStep } from "~/lib/back";

/** AC20: the website's address book as rows. Back closes an open form first. */
export function AddressBookScreen() {
  const t = useTranslations("addressBook");
  return (
    <Page title={t("title")}>
      <AddressBookView look="rows" onForm={setBackStep} />
    </Page>
  );
}
