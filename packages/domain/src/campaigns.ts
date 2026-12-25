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

/** How many SMS a text makes. One SMS holds 160 places in 7 bits or 70 in UCS-2; each part of a long one holds 153 or 67. */
export function smsParts(text: string): SmsParts {
  let units = 0;
  for (const char of text) {
    if (GSM_BASIC.has(char)) units += 1;
    else if (GSM_EXTENSION.has(char)) units += 2;
    // `length` counts UTF-16 units, which is what UCS-2 carries.
    else return partsOf("ucs2", text.length, 70, 67);
  }
  return partsOf("gsm7", units, 160, 153);
}

const partsOf = (
  encoding: SmsParts["encoding"],
  units: number,
  single: number,
  each: number,
): SmsParts => ({
  encoding,
  units,
  parts: units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / each),
});

/** The text as it leaves: the server adds the way out on a new line, `template` with its `{link}` replaced. */
export const campaignSms = (text: string, template: string, link: string): string =>
  `${text}\n${template.replace("{link}", () => link)}`;
