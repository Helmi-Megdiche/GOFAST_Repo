import { messages } from "@fastgo/i18n";
import { NewCampaignScreen } from "@/components/campaigns/campaign-form";
import { wayOutLink, wayOutSite, type WayOut } from "@/lib/campaigns";
import { resolveLocale, type PageParams } from "@/lib/page";

/** The line the worker adds after every SMS (`apps/api/src/campaigns/send.ts`), to count the SMS a text makes. */
const wayOut = (site: string): WayOut => {
  const of = (lang: "fr" | "ar" | "en") => ({
    template: messages[lang].apiSms.campaignOptOut,
    link: wayOutLink(site, lang),
  });
  return { fr: of("fr"), ar: of("ar"), en: of("en") };
};

/** A34 (BO-18): prepare a campaign. */
export default async function NewCampaignPage({ params }: PageParams) {
  await resolveLocale(params);
  const { site, estimated } = wayOutSite(process.env.PUBLIC_WEB_URL);
  return <NewCampaignScreen wayOut={wayOut(site)} estimated={estimated} />;
}
