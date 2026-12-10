import { getTranslations } from "next-intl/server";
import { Button, Card, Container, Icon, Section } from "@fastgo/ui";
import { InstallSteps } from "@/components/install/install-steps";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/installer", "installer");

/**
 * Add GOFAST to the home screen (FE-13, IP01). Both platforms are always shown: no detection, the
 * page is server rendered and the same for everyone. There is no in-page install button on purpose
 * (it needs a service worker), see "Installable app (GH-37)" in apps/web/CLAUDE.md.
 */
export default async function InstallPage({ params }: PageParams) {
  await resolveLocale(params);
  const t = await getTranslations("install");

  return (
    <Section compact>
      <Container>
        <div className="mx-auto flex max-w-[640px] flex-col gap-8">
          <div className="flex flex-col gap-3">
            <h1 className="text-d2">{t("title")}</h1>
            <p className="text-lead text-muted">{t("lead")}</p>
          </div>

          <Card as="section" aria-labelledby="install-iphone" className="flex flex-col gap-5">
            <h2 id="install-iphone" className="text-h4">
              {t("iphone.title")}
            </h2>
            <InstallSteps
              steps={[
                {
                  title: (
                    <>
                      {t("iphone.share")}
                      <Icon name="ul" size="sm" />
                    </>
                  ),
                  hint: t("iphone.shareHint"),
                },
                { title: t("iphone.home"), hint: t("iphone.homeHint") },
                { title: t("iphone.add"), hint: t("iphone.addHint") },
              ]}
            />
          </Card>

          <Card as="section" aria-labelledby="install-android" className="flex flex-col gap-5">
            <h2 id="install-android" className="text-h4">
              {t("android.title")}
            </h2>
            <InstallSteps
              steps={[
                { title: t("android.menu"), hint: t("android.menuHint") },
                { title: t("android.install"), hint: t("android.installHint") },
                { title: t("android.confirm"), hint: t("android.confirmHint") },
              ]}
            />
          </Card>

          <p className="text-sm text-muted">{t("smsNote")}</p>

          <Button as={Link} href="/compte" variant="secondary" className="self-start">
            {t("continue")}
          </Button>
        </div>
      </Container>
    </Section>
  );
}
