import { messages } from "@fastgo/i18n";
import { NewCampaignScreen } from "@/components/campaigns/campaign-form";
import { wayOutLink, type WayOut } from "@/lib/campaigns";
import { resolveLocale, type PageParams } from "@/lib/page";

/** The line the worker adds after every SMS (`apps/api/src/campaigns/send.ts`), to count the SMS a text makes. */
const wayOut = (): WayOut => {
  // The worker reads the same variable. Without it the count is an estimate: only the length of the address differs.
  const site = process.env.PUBLIC_WEB_URL || "https://www.fastgo.example";
  const of = (lang: "fr" | "ar" | "en") => ({
    template: messages[lang].apiSms.campaignOptOut,
    link: wayOutLink(site, lang),
  });
  return { fr: of("fr"), ar: of("ar"), en: of("en") };
};

/** A34 (BO-18): prepare a campaign. */
export default async function NewCampaignPage({ params }: PageParams) {
  await resolveLocale(params);
  return <NewCampaignScreen wayOut={wayOut()} />;
}
