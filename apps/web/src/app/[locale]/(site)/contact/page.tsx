import { getTranslations } from "next-intl/server";
import { Container, Section } from "@fastgo/ui";
import { ContactColumns, type ContactDetail } from "@/components/contact/contact-columns";
import { ContactForm } from "@/components/contact/contact-form";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/contact", "contact");

/** Contact (FE-06, W07-Contact). Details stay as placeholders until GOFAST sends them. */
export default async function ContactPage({ params }: PageParams) {
  await resolveLocale(params);
  const t = await getTranslations("contact");
  const p = await getTranslations("placeholders");

  const details: ContactDetail[] = [
    { icon: "phone", text: p("phone") },
    { icon: "msg", text: p("email") },
    { icon: "pin", text: p("address") },
    { icon: "clock", text: p("supportHours") },
  ];

  return (
    <Section compact>
      <Container>
        <ContactColumns
          intro={
            <>
              <p className="text-eyebrow">{t("eyebrow")}</p>
              <h1 className="text-d2">{t("title")}</h1>
              <p className="text-lead">{t("lead")}</p>
            </>
          }
          details={details}
          form={<ContactForm />}
        />
      </Container>
    </Section>
  );
}
