"use client";

import { useLocale, useTranslations } from "next-intl";
import { CAMPAIGN_HOURS } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Alert, Badge, KeyValue, Ltr, type BadgeTone } from "@fastgo/ui";
import type { OneAnswer } from "@/lib/answers";
import {
  waitsForHours,
  type Campaign,
  type CampaignReach,
  type CampaignState,
} from "@/lib/campaigns";
import { DateOnly } from "../format";
import { Loading, ReadError } from "../orders/read-states";

/** A whole number, in Latin digits in Arabic too, left-to-right. */
export function Count({ value }: { value: number }) {
  const locale = useLocale() as Locale;
  return <Ltr>{new Intl.NumberFormat(locale === "ar" ? "en" : locale).format(value)}</Ltr>;
}

const TONES: Record<CampaignState, BadgeTone> = {
  draft: "warning",
  scheduled: "info",
  sending: "info",
  done: "success",
  ended: "neutral",
  stopped: "danger",
};
export function CampaignStateBadge({
  campaign,
}: {
  campaign: Pick<Campaign, "state" | "sms_counts" | "email_counts" | "ends_on">;
}) {
  const t = useTranslations("backoffice.campaigns.state");
  const { state } = campaign;
  return (
    <Badge tone={TONES[state]} className="whitespace-normal!">
      {waitsForHours(campaign, new Date())
        ? t("startsFrom", { hour: String(CAMPAIGN_HOURS.from) })
        : t(state)}
    </Badge>
  );
}

export function CampaignDates({ campaign }: { campaign: Pick<Campaign, "starts_on" | "ends_on"> }) {
  const t = useTranslations("backoffice.campaigns");
  return (
    <span>
      {t.rich("dates", {
        from: () => <DateOnly value={campaign.starts_on} />,
        to: () => <DateOnly value={campaign.ends_on} />,
      })}
    </span>
  );
}

/** The counts of an audience, or what the read of them says instead. */
export function Reach({
  answer,
  onRetry,
  channels,
}: {
  answer: OneAnswer<CampaignReach> | null;
  onRetry: () => void;
  channels: { sms: boolean; email: boolean };
}) {
  const t = useTranslations("backoffice.campaigns.reach");
  const retry = useTranslations("backoffice.campaigns")("retry");
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={retry} onRetry={onRetry} />;
  const { people, sms, email } = answer.item;
  return (
    <KeyValue
      items={[
        { term: t("people"), value: <Count value={people} /> },
        ...(channels.sms ? [{ term: t("sms"), value: <Count value={sms} /> }] : []),
        ...(channels.email ? [{ term: t("email"), value: <Count value={email} /> }] : []),
      ]}
    />
  );
}

/** How long the e-mails take to leave, with a warning when the chosen days are too few. */
export function EmailPace({
  reach,
  days,
  chosen,
}: {
  reach: CampaignReach;
  /** In how many days they all leave; null when none may. */
  days: number | null;
  /** The days still open, null while the dates say nothing. */
  chosen: number | null;
}) {
  const t = useTranslations("backoffice.campaigns.reach");
  if (days === null) return <Alert tone="warning">{t("never")}</Alert>;
  if (days <= 1 && (chosen === null || days <= chosen)) return null;
  const tooLong = chosen !== null && days > chosen;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted">
        {t.rich("perDay", { n: () => <Count value={reach.emails_per_day} /> })}{" "}
        {t.rich("days", { count: days, n: (chunks) => <Ltr>{chunks}</Ltr> })}
      </p>
      {tooLong ? (
        <Alert tone="warning">{t.rich("tooLong", { n: () => <Count value={chosen} /> })}</Alert>
      ) : null}
    </div>
  );
}
