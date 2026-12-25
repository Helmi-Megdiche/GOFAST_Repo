import { messages } from "@fastgo/i18n";
import { NewCampaignScreen } from "@/components/campaigns/campaign-form";
import { wayOutLink, type WayOut } from "@/lib/campaigns";
import { resolveLocale, type PageParams } from "@/lib/page";

/**
 * The server adds a line with the way out after every SMS. Until the API's own text (`apiSms.campaignOptOut`) is in the catalogs, an
 * estimate of the same length counts it: connect it here.
 */
const wayOut = (): WayOut => {
  // PROVISIONAL: the address of the website only changes the length of the link.
  const site = process.env.NEXT_PUBLIC_SITE_URL || "https://www.fastgo.example";
  const of = (lang: "fr" | "ar" | "en") => ({
    template: messages[lang].backoffice.campaigns.optOutEstimate,
    link: wayOutLink(site, lang),
  });
  return { fr: of("fr"), ar: of("ar"), en: of("en") };
};

/** A34 (BO-18): prepare a campaign. */
export default async function NewCampaignPage({ params }: PageParams) {
  await resolveLocale(params);
  return <NewCampaignScreen wayOut={wayOut()} />;
}
