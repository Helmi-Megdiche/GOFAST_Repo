import { CLAIM_MESSAGE_MAX_CHARS, CONTACT_NAME_MAX_CHARS } from "@fastgo/domain";
import { z } from "@/lib/zod";
import { emailField, phoneField, requiredText, type FormErrorCode } from "./schemas";

/** FE-11: the quote request of the merchants page, sent as a contact request of type "quote". */

export const PARCEL_VOLUMES = ["under50", "from50to200", "over200"] as const;
export type ParcelVolume = (typeof PARCEL_VOLUMES)[number];

/** Code points as the API receives them: a multipart form sends a line break as two characters. */
const sentLength = (value: string) => [...value.replace(/\r?\n/g, "\r\n")].length;

/** The header lines, then the visitor's text after a blank line. */
export function quoteMessage(header: readonly string[], text: string): string {
  const typed = text.trim();
  return typed === "" ? header.join("\n") : `${header.join("\n")}\n\n${typed}`;
}

/** How long the visitor's text may be so that the message fits with the longest of the headers. */
export function textLimit(headers: readonly (readonly string[])[]): number {
  const longest = Math.max(...headers.map((header) => sentLength(header.join("\n"))));
  return CLAIM_MESSAGE_MAX_CHARS - longest - sentLength("\n\n");
}

const code = (value: FormErrorCode) => value;

export function quoteRequestSchema(maxText: number) {
  return z.object({
    shop: requiredText.refine(
      (value) => [...value.trim()].length <= CONTACT_NAME_MAX_CHARS,
      code("nameTooLong"),
    ),
    phone: phoneField,
    email: emailField,
    volume: z
      .string()
      .refine((value) => (PARCEL_VOLUMES as readonly string[]).includes(value), code("required")),
    message: z
      .string()
      .refine((value) => sentLength(value.trim()) <= maxText, code("messageTooLong")),
    captchaToken: z.string().min(1, code("captchaRequired")),
  });
}
export type QuoteRequestValues = z.infer<ReturnType<typeof quoteRequestSchema>>;
