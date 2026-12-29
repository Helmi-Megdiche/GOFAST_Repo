"use client";

import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import {
  approveCampaign,
  fetchReach,
  stopCampaign,
  type Campaign,
  type CampaignRefusal,
} from "@/lib/campaigns";
import { ConfirmDialog } from "../confirm-dialog";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useStepWith } from "../use-step";

export type Ask = { step: "approve" | "stop"; campaign: Campaign };

/** The confirmation of an approval (it says how many people will be written to) or of a stop (it is final). */
export function StepDialog({
  asked,
  onClose,
}: {
  asked: Ask | null;
  onClose: (done: boolean, stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.campaigns");
  const errors = useTranslations("backoffice.campaigns.errors");
  const step = useStepWith<Campaign, CampaignRefusal>((refusal) => errors(refusal));
  const approving = asked?.step === "approve";
  const campaign = asked?.campaign;
  const audience = approving ? campaign?.audience : undefined;
  const reach = useRead(
    async (client) => (audience ? fetchReach(client, audience) : ({ status: "idle" } as const)),
    `campaign-reach:${campaign?.id ?? ""}:${audience ?? ""}`,
  );
  const answer = reach.answer;
  const counts = answer?.status === "ok" ? answer.item : null;
  const close = () => {
    const stale = step.error !== null;
    step.setError(null);
    onClose(false, stale);
  };
  async function confirm({ step: action, campaign }: Ask) {
    const send = action === "approve" ? approveCampaign : stopCampaign;
    const done = await step.run(`${action}:${campaign.id}`, (client, key) =>
      send(client, campaign.id, key),
    );
    if (done) onClose(true, false);
  }
  const n = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;
  const name = () => <bdi>{campaign?.name}</bdi>;
  return (
    <ConfirmDialog
      destructive={!approving}
      open={asked !== null}
      title={t(approving ? "approveTitle" : "stopTitle")}
      confirm={t(approving ? "approveConfirm" : "stopConfirm")}
      cancel={t("cancel")}
      sending={t("sending")}
      busy={step.busy}
      disabled={approving && !counts}
      error={step.error}
      onConfirm={() => asked && void confirm(asked)}
      onClose={close}
    >
      {campaign && approving ? (
        <>
          <p>{t.rich("approveText", { name })}</p>
          {answer === null ? (
            <Loading>{t("reach.loading")}</Loading>
          ) : !counts ? (
            <ReadError message={t("reach.error")} retry={t("retry")} onRetry={reach.reload} />
          ) : (
            <ul className="flex flex-col gap-1 font-semibold text-ink">
              {campaign.sms ? <li>{t.rich("approveSms", { count: counts.sms, n })}</li> : null}
              {campaign.email ? (
                <li>{t.rich("approveEmail", { count: counts.email, n })}</li>
              ) : null}
            </ul>
          )}
          <p>{t("approveNow")}</p>
          <p className="font-semibold text-ink">{t("noRecall")}</p>
        </>
      ) : (
        <>
          <p>{t.rich("stopText", { name })}</p>
          <p>{t("stopKeeps")}</p>
        </>
      )}
    </ConfirmDialog>
  );
}
