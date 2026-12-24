import { useTranslations } from "use-intl";
import { ContactForm } from "@/components/contact/contact-form";
import { Page, PADDED } from "~/components/page";

/** The website's contact form (FE-06). Its requests carry no token (lib/app-fetch.ts). */
export function ContactScreen() {
  const t = useTranslations("help.notFound");
  return (
    <Page title={t("cta")} className={PADDED}>
      <ContactForm />
    </Page>
  );
}
