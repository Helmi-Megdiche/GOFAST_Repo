"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CAMPAIGN_BODY_MAX,
  CAMPAIGN_NAME_MAX,
  CAMPAIGN_SMS_MAX,
  CAMPAIGN_SUBJECT_MAX,
  campaignSms,
  smsParts,
} from "@fastgo/domain";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
  Ltr,
  PageHeader,
  RadioCard,
  Textarea,
} from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import {
  AUDIENCES,
  CAMPAIGN_LANGS,
  campaignRefusalField,
  canPrepareCampaign,
  createCampaign,
  daysOpen,
  emailDays,
  emptyCampaignForm,
  fetchReach,
  isDirty,
  parseCampaignForm,
  type Campaign,
  type CampaignErrors,
  type CampaignField,
  type CampaignForm,
  type CampaignLang,
  type CampaignRefusal,
  type Texts,
  type WayOut,
} from "@/lib/campaigns";
import { todayTunis } from "@/lib/dates";
import { ConfirmDialog } from "../confirm-dialog";
import { useRole } from "../merchants/shared";
import { ForbiddenPage } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { useLeaveGuard } from "../zones/use-leave-guard";
import { Count, EmailPace, Reach } from "./shared";

/** "Nouvelle campagne" (operations and admin): a draft until management approves it. */
type Props = {
  wayOut: WayOut;
  /** The server does not know the site's address: the count of SMS is said to be approximate. */
  estimated: boolean;
};

export function NewCampaignScreen(props: Props) {
  const role = useRole();
  if (!role) return null;
  return canPrepareCampaign(role) ? <NewCampaign {...props} /> : <ForbiddenPage />;
}

function NewCampaign({ wayOut, estimated }: Props) {
  const t = useTranslations("backoffice.campaigns");
  const f = useTranslations("backoffice.campaigns.form");
  const problems = useTranslations("backoffice.campaigns.problems");
  const refusals = useTranslations("backoffice.campaigns.errors");
  const router = useRouter();
  const { signOut } = useSession();
  const send = useId();
  const step = useCreateStepWith<Campaign, CampaignRefusal>((refusal) => refusals(refusal));
  const [form, setForm] = useState<CampaignForm>(emptyCampaignForm);
  const [errors, setErrors] = useState<CampaignErrors>({});
  /** A refusal of the server about one field. */
  const [refused, setRefused] = useState<CampaignRefusal | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [saved, setSaved] = useState(false);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (attempt > 0)
      body.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"], fieldset[data-invalid] input')
        ?.focus();
  }, [attempt]);
  useLeaveGuard(
    !saved && isDirty(form),
    (go) => setLeaving(() => go),
    () =>
      void signOut().then((done) => {
        if (done) router.replace("/connexion");
      }),
  );

  const { answer, reload } = useRead(
    (client) => fetchReach(client, form.audience),
    `reach:${form.audience}`,
  );
  const reach = answer?.status === "ok" ? answer.item : null;
  const today = todayTunis();

  const set = (patch: Partial<CampaignForm>) => {
    setForm((now) => ({ ...now, ...patch }));
    setRefused(null);
  };
  const text = (key: "smsText" | "subject" | "body", lang: CampaignLang, value: string) =>
    set({ [key]: { ...form[key], [lang]: value } satisfies Texts });
  const error = (field: CampaignField) => {
    const problem = errors[field];
    if (problem) return problems(problem);
    return refused && campaignRefusalField(refused) === field ? refusals(refused) : undefined;
  };

  async function submit() {
    const parsed = parseCampaignForm(form, todayTunis());
    setErrors(parsed.ok ? {} : parsed.errors);
    setRefused(null);
    if (!parsed.ok) return setAttempt((n) => n + 1);
    const done = await step.run(
      JSON.stringify(parsed.body),
      (client, key) => createCampaign(client, parsed.body, key),
      (refusal) => {
        if (!campaignRefusalField(refusal)) return;
        // Said on the field, not a second time under the form.
        step.setError(null);
        setRefused(refusal);
        setAttempt((n) => n + 1);
      },
    );
    if (!done) return;
    setSaved(true);
    router.push("/campagnes?creee=1");
  }

  const direction = (lang: CampaignLang) => ({ lang, dir: lang === "ar" ? "rtl" : "ltr" });
  const smsField = (lang: CampaignLang) => {
    const value = form.smsText[lang];
    const { template, link } = wayOut[lang];
    const parts = value === "" ? 0 : smsParts(campaignSms(value, template, link)).parts;
    return (
      <Field
        key={lang}
        label={f(`sms.${lang}`)}
        required
        error={error(`sms.${lang}`)}
        hint={
          <span data-counter={lang} className="flex flex-wrap justify-between gap-x-3">
            <span>
              {f.rich("counter", {
                chars: () => <Count value={[...value].length} />,
                max: () => <Count value={CAMPAIGN_SMS_MAX} />,
              })}
            </span>
            <span>
              {f.rich(estimated ? "partsAbout" : "parts", {
                count: parts,
                n: (chunks) => <Ltr>{chunks}</Ltr>,
              })}
            </span>
          </span>
        }
      >
        <Textarea
          {...direction(lang)}
          maxLength={CAMPAIGN_SMS_MAX}
          value={value}
          onChange={(e) => text("smsText", lang, e.target.value)}
        />
      </Field>
    );
  };

  return (
    <>
      <PageHeader
        title={f("title")}
        subtitle={f("intro")}
        actions={
          <Button as={Link} href="/campagnes" variant="ghost">
            {f("back")}
          </Button>
        }
      />
      <div ref={body} className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <StepFields step={step} send={send} className="flex flex-col gap-4">
          <Card className="flex flex-col gap-4">
            <Field label={f("name")} required hint={f("nameHint")} error={error("name")}>
              <Input
                autoComplete="off"
                maxLength={CAMPAIGN_NAME_MAX}
                value={form.name}
                onChange={(e) => set({ name: e.target.value })}
              />
            </Field>
            <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="mb-2 text-xs font-medium text-ink">{f("audience")}</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {AUDIENCES.map((audience) => (
                  <RadioCard
                    key={audience}
                    name="campaign-audience"
                    value={audience}
                    checked={form.audience === audience}
                    onChange={() => set({ audience })}
                    title={t(`audience.${audience}`)}
                  />
                ))}
              </div>
            </fieldset>
            <fieldset
              data-invalid={errors.channels ? true : undefined}
              aria-describedby={errors.channels ? "campaign-channels-error" : undefined}
              className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
            >
              <legend className="mb-2 text-xs font-medium text-ink">{f("channels")}</legend>
              <div className="flex flex-wrap gap-x-6 gap-y-1">
                <Checkbox
                  className="min-h-11 justify-center"
                  label={f("sendSms")}
                  checked={form.sms}
                  onChange={(e) => set({ sms: e.target.checked })}
                />
                <Checkbox
                  className="min-h-11 justify-center"
                  label={f("sendEmail")}
                  checked={form.email}
                  onChange={(e) => set({ email: e.target.checked })}
                />
              </div>
              {errors.channels ? (
                <p id="campaign-channels-error" className="text-sm font-medium text-danger">
                  {problems("channel")}
                </p>
              ) : null}
            </fieldset>
            <Alert>
              {f("linkNote")} {f("languages")}
            </Alert>
          </Card>
          {form.sms ? (
            <Card as="section" aria-label={t("channel.sms")} className="flex flex-col gap-4">
              <h2 className="text-h4">{t("channel.sms")}</h2>
              {CAMPAIGN_LANGS.map(smsField)}
            </Card>
          ) : null}
          {form.email ? (
            <Card as="section" aria-label={t("channel.email")} className="flex flex-col gap-4">
              <h2 className="text-h4">{t("channel.email")}</h2>
              {CAMPAIGN_LANGS.map((lang) => (
                <div key={lang} className="flex flex-col gap-3">
                  <Field label={f(`subject.${lang}`)} required error={error(`subject.${lang}`)}>
                    <Input
                      {...direction(lang)}
                      autoComplete="off"
                      maxLength={CAMPAIGN_SUBJECT_MAX}
                      value={form.subject[lang]}
                      onChange={(e) => text("subject", lang, e.target.value)}
                    />
                  </Field>
                  <Field label={f(`body.${lang}`)} required error={error(`body.${lang}`)}>
                    <Textarea
                      {...direction(lang)}
                      rows={5}
                      maxLength={CAMPAIGN_BODY_MAX}
                      value={form.body[lang]}
                      onChange={(e) => text("body", lang, e.target.value)}
                    />
                  </Field>
                </div>
              ))}
            </Card>
          ) : null}
          <Card className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              {(["startsOn", "endsOn"] as const).map((field) => (
                <Field key={field} label={f(field)} required error={error(field)}>
                  <Input
                    type="date"
                    dir="ltr"
                    min={today}
                    value={form[field]}
                    onChange={(e) => set({ [field]: e.target.value })}
                  />
                </Field>
              ))}
            </div>
            <p className="text-sm text-muted">{f("datesHint")}</p>
          </Card>
        </StepFields>
        <div className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-18">
          <Card as="section" aria-labelledby="reach-title" className="flex flex-col gap-3">
            <h2 id="reach-title" className="text-h4">
              {t("reach.title")}
            </h2>
            <div aria-live="polite">
              <Reach
                answer={answer}
                onRetry={reload}
                channels={{ sms: form.sms, email: form.email }}
              />
            </div>
            <p className="text-2xs text-muted">{t("reach.note")}</p>
            <div aria-live="polite">
              {form.email && reach ? (
                <EmailPace
                  reach={reach}
                  days={emailDays(reach.email, reach.emails_per_day)}
                  chosen={daysOpen(form.startsOn, form.endsOn, today)}
                />
              ) : null}
            </div>
          </Card>
          {step.error ? <Alert tone="error">{step.error}</Alert> : null}
          <Button
            id={send}
            fullWidth
            onClick={() => void submit()}
            disabled={step.busy || saved}
            aria-busy={step.busy}
          >
            {step.busy ? t("sending") : f("submit")}
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={leaving !== null}
        title={t("leave.title")}
        confirm={t("leave.leave")}
        cancel={t("leave.stay")}
        sending=""
        busy={false}
        error={null}
        onConfirm={() => {
          const go = leaving;
          setSaved(true);
          setLeaving(null);
          go?.();
        }}
        onClose={() => setLeaving(null)}
      >
        <p>{t("leave.text")}</p>
      </ConfirmDialog>
    </>
  );
}
