import type { ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import { Card, Container, Section } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/fermer-mon-compte", "closeAccount");

// docs/spec/reponses-gofast.md, Conservation (D9): to be confirmed by the accountant and the lawyer
const INVOICE_YEARS = 10;
const PROOF_MONTHS = 12;

const LINK = "font-semibold text-orange-dark underline";

const link = (href: string) =>
  function PageLink(chunks: ReactNode) {
    return (
      <Link href={href} className={LINK}>
        {chunks}
      </Link>
    );
  };

function Way({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card as="section" aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-h4">
        {title}
      </h2>
      {children}
    </Card>
  );
}

function Points({ title, intro, items }: { title: string; intro?: string; items: string[] }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-h4">{title}</h2>
      {intro ? <p className="text-muted">{intro}</p> : null}
      <ul className="flex list-disc flex-col gap-1 ps-5 text-muted">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

/**
 * How to close a GOFAST account (ESP-02, R105): the public web link Google Play asks for. No
 * mockup. The names of the buttons and pages come from the screens' own keys.
 */
export default async function CloseAccountPage({ params }: PageParams) {
  await resolveLocale(params);
  const t = await getTranslations("closeAccount");
  const all = await getTranslations();

  const close = all("profile.account.close");
  const confirm = all("profile.close.confirm");

  return (
    <Section compact>
      <Container>
        <article className="mx-auto flex max-w-[720px] flex-col gap-8">
          <div className="flex flex-col gap-4">
            <p className="text-eyebrow">{t("eyebrow")}</p>
            <h1 className="text-d2">{t("title")}</h1>
            <p className="text-lead">{t("lead")}</p>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <Way id="close-in-app" title={t("app.title")}>
              <ol className="flex list-decimal flex-col gap-2 ps-5">
                <li>{t("app.open", { account: all("clientApp.tabs.account") })}</li>
                <li>{t("app.tap", { close })}</li>
                <li>{t("app.confirm", { confirm })}</li>
              </ol>
            </Way>
            <Way id="close-on-site" title={t("site.title")}>
              <ol className="flex list-decimal flex-col gap-2 ps-5">
                <li>
                  {t.rich("site.signIn", {
                    profile: all("account.nav.profile"),
                    link: link("/compte/profil"),
                  })}
                </li>
                <li>{t("site.close", { section: all("profile.account.title"), close })}</li>
                <li>{t("site.confirm", { confirm })}</li>
              </ol>
              <p className="text-sm text-muted">
                {t.rich("site.appOnly", {
                  forgot: all("auth.forgot.title"),
                  link: link("/mot-de-passe"),
                })}
              </p>
            </Way>
          </div>

          <Points
            title={t("refused.title")}
            intro={t("refused.intro")}
            items={[t("refused.orders"), t("refused.payment"), t("refused.claims")]}
          />
          <Points
            title={t("erased.title")}
            items={[
              t("erased.identity"),
              t("erased.access"),
              t("erased.unused"),
              t("erased.instructions"),
              t("erased.messages"),
            ]}
          />
          <Points
            title={t("kept.title")}
            items={[
              t("kept.invoices", { years: INVOICE_YEARS }),
              t("kept.proofs", { months: PROOF_MONTHS }),
              t("kept.orders"),
              t("kept.claims"),
              t("kept.feedback"),
            ]}
          />

          <section className="flex flex-col gap-2 border-t border-line pt-6">
            <h2 className="text-h4">{t("help.title")}</h2>
            <p>{t.rich("help.text", { link: link("/contact") })}</p>
          </section>
        </article>
      </Container>
    </Section>
  );
}
