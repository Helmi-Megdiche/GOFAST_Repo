import { z } from "@/lib/zod";
import {
  CLAIM_MESSAGE_MAX_CHARS,
  CONTACT_NAME_MAX_CHARS,
  MAX_ATTACHMENT_BYTES,
  isValidTrackingCode,
} from "@fastgo/domain";
import { DRIVER_VEHICLES } from "../data/driver";

/**
 * Validation rules for the public forms. Messages are error codes, not text: each form looks the
 * code up in `forms.errors.<code>` of the message catalogs (fr, ar, en).
 */
export type FormErrorCode =
  | "required"
  | "phoneInvalid"
  | "emailInvalid"
  | "trackingInvalid"
  | "addressTooShort"
  | "attachmentTooLarge"
  | "attachmentStorageFull"
  | "attachmentBadType"
  | "pdfRefused"
  | "documentRequired"
  | "captchaRequired"
  | "nameTooLong"
  | "messageTooLong";

const code = (value: FormErrorCode) => value;

// Tunisian numbers have 8 digits, with or without +216 / 00216 (spaces and dashes ignored), and never start with 0 or 1.
const PHONE = /^(?:\+216|00216)?[2-9]\d{7}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const requiredText = z.string().refine((value) => value.trim() !== "", code("required"));

/** Not over `max` code points once trimmed: the api's count (a pair of UTF-16 units is one character). */
const within = (max: number) => (value: string) => [...value.trim()].length <= max;

export const phoneField = z
  .string()
  .refine((value) => value.trim() !== "", code("required"))
  .refine((value) => PHONE.test(value.replace(/[\s-]/g, "")), code("phoneInvalid"));

export const emailField = z
  .string()
  .refine((value) => value.trim() !== "", code("required"))
  .refine((value) => EMAIL.test(value.trim()), code("emailInvalid"));

/** Required tracking code: trimmed, uppercased, FG-XXXX-XXXX. */
export const trackingCodeField = z
  .string()
  .refine((value) => value.trim() !== "", code("required"))
  .refine(isValidTrackingCode, code("trackingInvalid"));

/** Optional tracking code: an empty field is valid, a filled one must match. */
export const optionalTrackingCodeField = z
  .string()
  .refine((value) => value.trim() === "" || isValidTrackingCode(value), code("trackingInvalid"));

export const addressField = z
  .string()
  .refine((value) => value.trim() !== "", code("required"))
  .refine((value) => value.trim().length >= 3, code("addressTooShort"));

/** Optional file, at most 5 MB (exactly 5 MB is accepted). */
export const attachmentField = z
  .custom<File | null>()
  .refine((file) => file == null || file.size <= MAX_ATTACHMENT_BYTES, code("attachmentTooLarge"));

export const trackingFormSchema = z.object({ code: trackingCodeField });
export type TrackingFormValues = z.infer<typeof trackingFormSchema>;

export const zoneFormSchema = z.object({ address: addressField });
export type ZoneFormValues = z.infer<typeof zoneFormSchema>;

export const contactFormSchema = z.object({
  type: z.enum(["question", "quote", "claim"]),
  name: requiredText.refine(within(CONTACT_NAME_MAX_CHARS), code("nameTooLong")),
  phone: phoneField,
  email: emailField,
  trackingCode: optionalTrackingCodeField,
  message: requiredText.refine(within(CLAIM_MESSAGE_MAX_CHARS), code("messageTooLong")),
  attachment: attachmentField,
  captchaToken: z.string().min(1, code("captchaRequired")),
});
export type ContactFormValues = z.infer<typeof contactFormSchema>;

/** W08 (FE-05): the text fields. The papers are checked as they are picked (lib/driver/paper-queue.ts). */
export const driverFormSchema = z.object({
  fullName: requiredText.refine(within(CONTACT_NAME_MAX_CHARS), code("nameTooLong")),
  phone: phoneField,
  vehicle: z.enum(DRIVER_VEHICLES),
});
export type DriverFormValues = z.infer<typeof driverFormSchema>;
