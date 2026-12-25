"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Alert,
  Button,
  Card,
  Icon,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import {
  canApproveCampaign,
  canPrepareCampaign,
  canStopCampaign,
  fetchCampaigns,
  isStoppable,
  totalOf,
  type Campaign,
  type CampaignCounts,
} from "@/lib/campaigns";
import { MoreFooter, usePagedList } from "../list";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { CampaignDetail } from "./campaign-detail";
import { StepDialog, type Ask } from "./step-dialog";
import { CampaignDates, CampaignStateBadge, Count } from "./shared";

/** A34 "Campagnes" (BO-18, YB1): every campaign, newest first, with the steps each role may take. */
export function CampaignsScreen() {
  const t = useTranslations("backoffice.campaigns");
  const role = useRole();
  const prepared = useSearchParams().get("creee") === "1";
  const [version, setVersion] = useState(0);
  const { answer, reload } = useRead((client) => fetchCampaigns(client), `campaigns:${version}`);
  const [notice, setNotice] = useState<string | null>(null);
  const [shown, setShown] = useState<Campaign | null>(null);
  const [asked, setAsked] = useState<Ask | null>(null);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (!role) return null;

  const changed = (message: string | null) => {
    setNotice(message);
    setVersion((n) => n + 1);
  };
  const ask = (next: Ask) => {
    setNotice(null);
    setShown(null);
    setAsked(next);
  };
  const said = notice ?? (prepared && version === 0 ? t("created") : null);
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          canPrepareCampaign(role) ? (
            <Button as={Link} href="/campagnes/nouvelle">
              <Icon name="plus" size="sm" />
              {t("new")}
            </Button>
          ) : null
        }
      />
      {said ? <Alert tone="success">{said}</Alert> : null}
      <Card as="section" flush aria-label={t("title")} className="flex min-w-0 flex-col">
        {answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
          </div>
        ) : (
          <CampaignTable answer={answer} onShow={setShown} onAsk={ask} />
        )}
      </Card>
      <CampaignDetail campaign={shown} onClose={() => setShown(null)} />
      <StepDialog
        asked={asked}
        onClose={(done, stale) => {
          const step = asked?.step;
          setAsked(null);
          if (done) changed(t(step === "approve" ? "approved" : "stopped"));
          else if (stale) changed(null);
        }}
      />
    </>
  );
}

function CampaignTable({
  answer,
  onShow,
  onAsk,
}: {
  answer: Extract<ListAnswer<Campaign>, { status: "ok" }>;
  onShow: (campaign: Campaign) => void;
  onAsk: (asked: Ask) => void;
}) {
  const t = useTranslations("backoffice.campaigns");
  const c = useTranslations("backoffice.campaigns.columns");
  const role = useRole()!;
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me?.account_id : undefined;
  const paged = usePagedList(answer, (client, cursor) => fetchCampaigns(client, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("title")} caption={t("title")} stacked>
          <THead>
            <Tr>
              <Th>{c("name")}</Th>
              <Th>{c("dates")}</Th>
              <Th>{c("messages")}</Th>
              <Th>{c("optOuts")}</Th>
              <Th>
                <span className="sr-only">{c("action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((campaign) => {
              const { name } = campaign;
              const approve = campaign.state === "draft" && canApproveCampaign(role);
              const stop = isStoppable(campaign.state) && canStopCampaign(role);
              return (
                <Tr key={campaign.id} data-campaign={campaign.id}>
                  <Td label={c("name")}>
                    <span className="flex min-w-0 flex-col items-start gap-1 group-data-stacked/table:@max-[600px]:items-end">
                      <bdi className="font-semibold wrap-anywhere">{name}</bdi>
                      <span className="text-2xs text-muted">
                        {t(`audience.${campaign.audience}`)}
                      </span>
                      <CampaignStateBadge state={campaign.state} />
                    </span>
                  </Td>
                  <Td label={c("dates")}>
                    <CampaignDates campaign={campaign} />
                  </Td>
                  <Td label={c("messages")}>
                    <span className="flex flex-col gap-2">
                      {campaign.sms ? <Channel channel="sms" counts={campaign.sms_counts} /> : null}
                      {campaign.email ? (
                        <Channel channel="email" counts={campaign.email_counts} />
                      ) : null}
                    </span>
                  </Td>
                  <Td label={c("optOuts")}>
                    <Count value={campaign.opt_outs} />
                  </Td>
                  <Td label={c("action")}>
                    <span className="flex flex-col items-start gap-2 group-data-stacked/table:@max-[600px]:items-end">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t("openOf", { name })}
                        onClick={() => onShow(campaign)}
                      >
                        {t("open")}
                      </Button>
                      {approve ? (
                        campaign.created_by === me ? (
                          <span className="max-w-48 text-2xs text-muted">{t("own")}</span>
                        ) : (
                          <Button
                            size="sm"
                            aria-label={t("approveOf", { name })}
                            onClick={() => onAsk({ step: "approve", campaign })}
                          >
                            {t("approve")}
                          </Button>
                        )
                      ) : null}
                      {stop ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("stopOf", { name })}
                          onClick={() => onAsk({ step: "stop", campaign })}
                        >
                          {t("stop")}
                        </Button>
                      ) : null}
                    </span>
                  </Td>
                </Tr>
              );
            })}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </>
  );
}

/** One channel of a campaign: sent out of all, then what failed and what will never leave. */
function Channel({ channel, counts }: { channel: "sms" | "email"; counts: CampaignCounts }) {
  const t = useTranslations("backoffice.campaigns");
  const total = totalOf(counts);
  const n = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;
  return (
    <span className="block">
      <span className="block text-2xs font-semibold text-muted">{t(`channel.${channel}`)}</span>
      {total === 0 ? (
        <span className="block text-muted">{t("counts.notStarted")}</span>
      ) : (
        <>
          <span className="block">
            {t.rich("counts.sent", {
              sent: () => <Count value={counts.sent} />,
              total: () => <Count value={total} />,
            })}
          </span>
          <span className="block text-2xs text-muted">
            {t.rich("counts.failed", { count: counts.failed, n })}
            {" · "}
            {t.rich("counts.skipped", { count: counts.skipped, n })}
          </span>
        </>
      )}
    </span>
  );
}
