import { tunisDayOf, tunisHour } from "./order/slots";
import type { BackofficeRole } from "./rights";

// BO-18 (YB1), SMS and e-mail campaigns. The cahier's matrix has no row for them, so their roles are lists here (PROVISIONAL, YB1),
// as `DOCUMENT_ROLES` does: the direction, operations and admin read and stop; operations and admin prepare; the direction approves.

export const CAMPAIGN_READERS = [
  "management",
  "operations",
  "admin",
] as const satisfies readonly BackofficeRole[];
export const CAMPAIGN_WRITERS = [
  "operations",
  "admin",
] as const satisfies readonly BackofficeRole[];
export const CAMPAIGN_APPROVERS = ["management"] as const satisfies readonly BackofficeRole[];

/** YB1, PROVISIONAL (team choice): campaign messages leave from `from` o'clock (included) to `to` (excluded), Africa/Tunis. */
export const CAMPAIGN_HOURS = { from: 9, to: 18 } as const;
export function isCampaignSendingHour(at: Date): boolean {
  const hour = tunisHour(at.getTime());
  return hour >= CAMPAIGN_HOURS.from && hour < CAMPAIGN_HOURS.to;
}
/** Sending hours are still to come, or open now, before the end of `endsOn` (a Tunis day, `YYYY-MM-DD`, included). */
export function isCampaignSendingDayLeft(endsOn: string, at: Date): boolean {
  const today = tunisDayOf(at.getTime());
  return endsOn > today || (endsOn === today && tunisHour(at.getTime()) < CAMPAIGN_HOURS.to);
}

/** The bounds of the contract (schemas/campaign.yaml). */
export const CAMPAIGN_NAME_MAX = 80;
export const CAMPAIGN_SMS_MAX = 320;
export const CAMPAIGN_SUBJECT_MAX = 120;
export const CAMPAIGN_BODY_MAX = 5000;

// GSM 03.38: the default 7-bit alphabet, and the characters of its extension table, which take two places.
const GSM_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const GSM_EXTENSION = new Set("\f^{}\\[~]|€");

export type SmsParts = { encoding: "gsm7" | "ucs2"; units: number; parts: number };

/**
 * How many SMS a text makes. One SMS holds 160 places in 7 bits or 70 in UCS-2; each part of a long one holds 153 or 67. A character of two
 * places (a GSM extension character, a UCS-2 surrogate pair) is never split over two parts: the part is filled one character at a time.
 */
export function smsParts(text: string): SmsParts {
  const gsm = [...text].every((char) => GSM_BASIC.has(char) || GSM_EXTENSION.has(char));
  const [single, each] = gsm ? [160, 153] : [70, 67];
  let units = 0;
  let parts = 1;
  let filled = 0;
  for (const char of text) {
    // `length` counts UTF-16 units, which is what UCS-2 carries.
    const size = gsm ? (GSM_EXTENSION.has(char) ? 2 : 1) : char.length;
    units += size;
    if (filled + size > each) {
      parts += 1;
      filled = 0;
    }
    filled += size;
  }
  return {
    encoding: gsm ? "gsm7" : "ucs2",
    units,
    parts: units === 0 ? 0 : units <= single ? 1 : parts,
  };
}

/** The text as it leaves: the server adds the way out on a new line, `template` with its `{link}` replaced. */
export const campaignSms = (text: string, template: string, link: string): string =>
  `${text}\n${template.replace("{link}", () => link)}`;
