"use client";

import { useTranslations } from "next-intl";
import { Button, Dialog } from "@fastgo/ui";
import { CAMPAIGN_LANGS, type Campaign, type CampaignLang } from "@/lib/campaigns";
import { DateTime, Name } from "../format";
import { CampaignDates, CampaignStateBadge } from "./shared";

const LANGUAGE = { fr: "french", ar: "arabic", en: "english" } as const;

/** One text as it was written, in its own direction. */
function Text({ lang, subject, body }: { lang: CampaignLang; subject?: string; body: string }) {
  const t = useTranslations("backoffice.campaigns.detail");
  return (
    <div className="flex flex-col gap-1">
      <h4 className="text-2xs font-semibold text-muted">{t(LANGUAGE[lang])}</h4>
      <div
        lang={lang}
        dir={lang === "ar" ? "rtl" : "ltr"}
        data-text={lang}
        className="rounded-md border border-line bg-fill-subtle px-3 py-2 text-start text-ink"
      >
        {subject === undefined ? null : (
          <p className="mb-1 font-semibold wrap-anywhere">{subject}</p>
        )}
        <p className="wrap-anywhere whitespace-pre-wrap">{body}</p>
      </div>
    </div>
  );
}

/** The full texts of one campaign, and who prepared, approved and stopped it. */
export function CampaignDetail({
  campaign,
  onClose,
}: {
  campaign: Campaign | null;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.campaigns");
  const person = (
    name: string | null,
    at: string | null,
    key: "preparedBy" | "approvedBy" | "stoppedBy",
  ) => (
    <li>
      {t.rich(key, { name: () => <Name>{name ?? t("nameMissing")}</Name> })}
      {at ? (
        <span className="block text-2xs text-muted">
          <DateTime value={at} />
        </span>
      ) : null}
    </li>
  );
  return (
    <Dialog
      open={campaign !== null}
      onClose={onClose}
      wide
      title={<bdi className="wrap-anywhere">{campaign?.name}</bdi>}
      actions={
        <Button type="submit" variant="secondary" autoFocus>
          {t("detail.close")}
        </Button>
      }
    >
      {campaign ? (
        // The texts scroll on their own: the title and the close button stay in view, and the dialog opens at the top.
        <div
          role="region"
          aria-label={campaign.name}
          tabIndex={0}
          className="flex max-h-[60dvh] flex-col gap-4 overflow-y-auto pe-1 text-start"
        >
          <div className="flex flex-wrap items-center gap-3">
            <CampaignStateBadge state={campaign.state} />
            <span>{t(`audience.${campaign.audience}`)}</span>
            <CampaignDates campaign={campaign} />
          </div>
          {campaign.sms ? (
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-ink">{t("detail.sms")}</h3>
              {CAMPAIGN_LANGS.map((lang) => (
                <Text key={lang} lang={lang} body={campaign.sms![lang]} />
              ))}
            </section>
          ) : null}
          {campaign.email ? (
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-ink">{t("detail.email")}</h3>
              {CAMPAIGN_LANGS.map((lang) => (
                <Text key={lang} lang={lang} {...campaign.email![lang]} />
              ))}
            </section>
          ) : null}
          <p className="text-2xs text-muted">{t("form.linkNote")}</p>
          <section className="flex flex-col gap-2">
            <h3 className="font-semibold text-ink">{t("detail.people")}</h3>
            <ul className="flex flex-col gap-2 text-ink">
              {person(campaign.created_by_name, campaign.created_at, "preparedBy")}
              {campaign.approved_by ? (
                person(campaign.approved_by_name, campaign.approved_at, "approvedBy")
              ) : (
                <li className="text-muted">{t("notApproved")}</li>
              )}
              {campaign.stopped_by
                ? person(campaign.stopped_by_name, campaign.stopped_at, "stoppedBy")
                : null}
            </ul>
          </section>
        </div>
      ) : null}
    </Dialog>
  );
}
