import type { components } from "@fastgo/contract";
import {
  CAMPAIGN_APPROVERS,
  CAMPAIGN_BODY_MAX,
  CAMPAIGN_NAME_MAX,
  CAMPAIGN_READERS,
  CAMPAIGN_SMS_MAX,
  CAMPAIGN_SUBJECT_MAX,
  CAMPAIGN_WRITERS,
  type BackofficeRole,
  isCampaignSendingDayLeft,
  isCampaignSendingHour,
} from "@fastgo/domain";
import { listAnswer, readOne, sendStep, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber } from "./dates";

// BO-18 (YB1): SMS and e-mail campaigns. Operations and admin prepare one, management approves it (never its own), all three can stop it.

export type Campaign = components["schemas"]["Campaign"];
export type CampaignCreate = components["schemas"]["CampaignCreate"];
export type CampaignAudience = components["schemas"]["CampaignAudience"];
export type CampaignState = components["schemas"]["CampaignState"];
export type CampaignReach = components["schemas"]["CampaignReach"];
export type CampaignCounts = components["schemas"]["CampaignChannelCounts"];

export const AUDIENCES: readonly CampaignAudience[] = ["all", "individuals", "merchants"];
/** The languages of the texts, in the order of the form. */
export const CAMPAIGN_LANGS = ["fr", "ar", "en"] as const;
export type CampaignLang = (typeof CAMPAIGN_LANGS)[number];

const may = (list: readonly BackofficeRole[], role: BackofficeRole) => list.includes(role);
export const canPrepareCampaign = (role: BackofficeRole) => may(CAMPAIGN_WRITERS, role);
export const canApproveCampaign = (role: BackofficeRole) => may(CAMPAIGN_APPROVERS, role);
export const canStopCampaign = (role: BackofficeRole) => may(CAMPAIGN_READERS, role);

/** A campaign that may still send something can be stopped. */
export const isStoppable = (state: CampaignState): boolean =>
  state === "draft" || state === "scheduled" || state === "sending";

/** A campaign that says it is sending while nothing left yet and nothing can, outside the sending hours. */
export const waitsForHours = (
  campaign: Pick<Campaign, "state" | "sms_counts" | "email_counts" | "ends_on">,
  now: Date,
): boolean =>
  campaign.state === "sending" &&
  campaign.sms_counts.sent === 0 &&
  campaign.email_counts.sent === 0 &&
  !isCampaignSendingHour(now) &&
  // After the last hour of its last day nothing leaves any more: the next hours open too late.
  isCampaignSendingDayLeft(campaign.ends_on, now);

// ---- The new campaign form ------------------------------------------------------------------------------------------------------

export type Texts = Record<CampaignLang, string>;
export type CampaignForm = {
  name: string;
  audience: CampaignAudience;
  sms: boolean;
  email: boolean;
  smsText: Texts;
  subject: Texts;
  body: Texts;
  startsOn: string;
  endsOn: string;
};

const noTexts = (): Texts => ({ fr: "", ar: "", en: "" });
export const emptyCampaignForm = (): CampaignForm => ({
  name: "",
  audience: "all",
  sms: true,
  email: false,
  smsText: noTexts(),
  subject: noTexts(),
  body: noTexts(),
  startsOn: "",
  endsOn: "",
});
export const isDirty = (form: CampaignForm): boolean =>
  JSON.stringify(form) !== JSON.stringify(emptyCampaignForm());

export type CampaignField =
  | "name"
  | "channels"
  | "startsOn"
  | "endsOn"
  | `sms.${CampaignLang}`
  | `subject.${CampaignLang}`
  | `body.${CampaignLang}`;
export type CampaignProblem =
  "required" | "tooLong" | "oneLine" | "channel" | "past" | "beforeStart";
export type CampaignErrors = Partial<Record<CampaignField, CampaignProblem>>;

/** The checks of the contract, before anything is sent. The server decides again. `today` is the day in Africa/Tunis. */
export function parseCampaignForm(
  form: CampaignForm,
  today: string,
): { ok: true; body: CampaignCreate } | { ok: false; errors: CampaignErrors } {
  const errors: CampaignErrors = {};
  const text = (field: CampaignField, value: string, max: number) => {
    if (value.trim() === "") errors[field] = "required";
    // The contract counts characters, not UTF-16 units.
    else if ([...value].length > max) errors[field] = "tooLong";
  };
  text("name", form.name.trim(), CAMPAIGN_NAME_MAX);
  if (!form.sms && !form.email) errors.channels = "channel";
  for (const lang of CAMPAIGN_LANGS) {
    if (form.sms) text(`sms.${lang}`, form.smsText[lang], CAMPAIGN_SMS_MAX);
  }
  for (const lang of CAMPAIGN_LANGS) {
    if (!form.email) continue;
    text(`subject.${lang}`, form.subject[lang], CAMPAIGN_SUBJECT_MAX);
    if (!errors[`subject.${lang}`] && /[\r\n]/.test(form.subject[lang]))
      errors[`subject.${lang}`] = "oneLine";
    text(`body.${lang}`, form.body[lang], CAMPAIGN_BODY_MAX);
  }
  if (!form.startsOn) errors.startsOn = "required";
  if (!form.endsOn) errors.endsOn = "required";
  else if (form.endsOn < today) errors.endsOn = "past";
  else if (form.startsOn && form.endsOn < form.startsOn) errors.endsOn = "beforeStart";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      name: form.name.trim(),
      audience: form.audience,
      sms: form.sms ? { ...form.smsText } : null,
      email: form.email
        ? {
            fr: { subject: form.subject.fr, body: form.body.fr },
            ar: { subject: form.subject.ar, body: form.body.ar },
            en: { subject: form.subject.en, body: form.body.en },
          }
        : null,
      starts_on: form.startsOn,
      ends_on: form.endsOn,
    },
  };
}

// ---- The way out ----------------------------------------------------------------------------------------------------------------

/** For each language, the line the server adds (with `{link}`) and a link of the length it will have: only to count the SMS. */
export type WayOut = Record<CampaignLang, { template: string; link: string }>;

/**
 * The public site of the way out (`PUBLIC_WEB_URL`, which the worker reads too). Without it the screen counts with an address of another
 * length, so its count of SMS is an estimate.
 */
export const wayOutSite = (value: string | undefined) => ({
  site: value || "https://www.fastgo.example",
  estimated: !value,
});

/** `<site>/<locale>/stop/<22 characters>`, the shape of the link of a message. */
export const wayOutLink = (site: string, lang: CampaignLang): string =>
  `${site.replace(/\/+$/, "")}/${lang}/stop/${"x".repeat(22)}`;

// ---- Counts and days ------------------------------------------------------------------------------------------------------------

export const totalOf = (counts: CampaignCounts): number =>
  counts.waiting + counts.sent + counts.failed + counts.skipped;

/** In about how many days all the e-mails leave; null when none may leave at all. */
export const emailDays = (emails: number, perDay: number): number | null =>
  emails === 0 ? 0 : perDay > 0 ? Math.ceil(emails / perDay) : null;

/** The days on which messages may still leave, both included; null while the dates say nothing. */
export function daysOpen(startsOn: string, endsOn: string, today: string): number | null {
  const first = dayNumber(startsOn);
  const last = dayNumber(endsOn);
  const now = dayNumber(today);
  if (first === null || last === null || now === null) return null;
  const days = last - Math.max(first, now) + 1;
  return days > 0 ? days : null;
}

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

/** A key of `backoffice.campaigns.errors`. */
export type CampaignRefusal =
  | "pastDate"
  | "endsInvalid"
  | "notDraft"
  | "alreadyStopped"
  | "alreadyOver"
  | "preparedBySelf"
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "busy"
  | "invalid";

export const campaignRefusalField = (refusal: CampaignRefusal): CampaignField | null =>
  refusal === "pastDate" || refusal === "endsInvalid" ? "endsOn" : null;

export function campaignRefusalOf(status: number, body: unknown): CampaignRefusal | null {
  const error = (
    body as { error?: { code?: string; fields?: { name?: string; reason?: string }[] } } | undefined
  )?.error;
  const fields = error?.fields ?? [];
  const reasons = fields.map((f) => f.reason);
  if (status === 403)
    return error?.code === "SAME_ACTOR" || reasons.includes("preparedBySelf")
      ? "preparedBySelf"
      : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    if (reasons.includes("notDraft")) return "notDraft";
    if (reasons.includes("alreadyOver")) return "alreadyOver";
    return reasons.includes("alreadyStopped") ? "alreadyStopped" : "busy";
  }
  if (status !== 400 && status !== 422) return null;
  if (reasons.includes("pastDate")) return "pastDate";
  return fields.some((f) => f.name === "ends_on" && f.reason === "invalid")
    ? "endsInvalid"
    : "invalid";
}

// ---- Reads and steps ------------------------------------------------------------------------------------------------------------

export async function fetchCampaigns(
  client: ApiClient,
  cursor?: string,
): Promise<ListAnswer<Campaign>> {
  try {
    const { data, response } = await client.GET("/v1/campaigns", {
      params: { query: cursor ? { cursor } : {} },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchReach = (client: ApiClient, audience: CampaignAudience) =>
  readOne<CampaignReach>(() =>
    client.GET("/v1/campaigns/audience", { params: { query: { audience } } }),
  );

export const createCampaign = (
  client: ApiClient,
  body: CampaignCreate,
  key: string,
): Promise<StepAnswerOf<Campaign, CampaignRefusal>> =>
  sendStep(
    () => client.POST("/v1/campaigns", { params: { header: { "Idempotency-Key": key } }, body }),
    campaignRefusalOf,
  );

export const approveCampaign = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<Campaign, CampaignRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/campaigns/{id}/approve", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    campaignRefusalOf,
  );

export const stopCampaign = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<Campaign, CampaignRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/campaigns/{id}/stop", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    campaignRefusalOf,
  );
