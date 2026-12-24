import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };

const texts = { fr: fr.apiPush, ar: ar.apiPush, en: en.apiPush } as const;

export type PushMoment = "departure" | "arrived" | "delivered";

/** The message the service worker shows: the shape of packages/contract/push-message.example.json, in the account's language (R904). */
export function pushMessage(
  locale: string,
  moment: PushMoment,
  orderStatus: string,
  trackingNumber: string,
) {
  const lang = locale in texts ? (locale as keyof typeof texts) : "fr";
  const key =
    moment === "delivered" && orderStatus === "partially_delivered" ? "partiallyDelivered" : moment;
  const t = texts[lang][key];
  return {
    title: t.title,
    body: t.body.replace("{tracking_number}", trackingNumber),
    tag: `${trackingNumber}:${moment}`,
    url: `/${lang}/compte/commandes/${trackingNumber}`,
    lang,
    dir: lang === "ar" ? "rtl" : "ltr",
  };
}
