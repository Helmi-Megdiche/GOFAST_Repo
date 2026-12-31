import type { components } from "@fastgo/contract";
import { normalizePhone } from "@fastgo/domain";
import type { FormErrorCode } from "../forms/schemas";
import type { ContactField, ContactPort, ContactResult, ContactSubmission } from "../data/ports";
import { createApiClient, UPLOAD_TIMEOUT_MS, type ApiClientOptions } from "./client";
import { asErrorBody } from "./errors";
import { wireName } from "./file-name";

type Client = ReturnType<typeof createApiClient>;

/** The timeout of the contact request, which carries an attachment. */
export const CONTACT_TIMEOUT_MS = UPLOAD_TIMEOUT_MS;

/** The typed client of the contact form: the default one, with the upload timeout. */
export function contactClient(options: ApiClientOptions = {}) {
  return createApiClient({ timeoutMs: CONTACT_TIMEOUT_MS, ...options });
}
type ContactBody = components["schemas"]["ContactRequestInput"];

/** The api's field names to the form's (the form state is camelCase). */
const FIELD_OF: Record<string, ContactField> = {
  type: "type",
  name: "name",
  phone: "phone",
  email: "email",
  tracking_code: "trackingCode",
  message: "message",
  file: "attachment",
  altcha: "captchaToken",
};

/**
 * The message code of a 400 reason on a field, or null when the form has no text for it (maxLength,
 * invalid, a second file, a missing captcha...). The reasons are the contract's: `required` and
 * `minLength` (blank), `pattern` (phone), `format` (e-mail), `tooLarge`, `badType`,
 * `pdfRefused`.
 */
function codeOf(field: ContactField, reason: string): FormErrorCode | null {
  if (field === "attachment") {
    if (reason === "tooLarge") return "attachmentTooLarge";
    if (reason === "pdfRefused") return "pdfRefused";
    if (reason === "badType" || reason === "type" || reason === "unexpectedFile")
      return "attachmentBadType";
    return null;
  }
  if (field === "name" || field === "message") {
    if (reason === "maxLength") return field === "name" ? "nameTooLong" : "messageTooLong";
    return reason === "required" || reason === "minLength" ? "required" : null;
  }
  if (field === "phone") return reason === "required" ? "required" : "phoneInvalid";
  if (field === "email") return reason === "required" ? "required" : "emailInvalid";
  return null;
}

function invalid(fields: { name: string; reason: string }[]): ContactResult {
  const mapped: Partial<Record<ContactField, FormErrorCode>> = {};
  let other = fields.length === 0;
  for (const { name, reason } of fields) {
    const field = FIELD_OF[name];
    const code = field ? codeOf(field, reason) : null;
    if (field && code) mapped[field] ??= code;
    else other = true;
  }
  return { status: "invalid", fields: mapped, other };
}

/** Seconds of a Retry-After header; null when missing or not a whole number. */
export function retryAfter(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw);
}

/**
 * The body, field by field from the form state, never from the form element (an empty file input
 * would send a part with no name). Empty tracking code and no file: no part (the contract's `file`
 * and `tracking_code` are optional). Each text field once.
 */
function formOf(input: ContactSubmission, phone: string): FormData {
  const form = new FormData();
  form.append("type", input.type);
  form.append("name", input.name);
  form.append("phone", phone);
  form.append("email", input.email);
  if (input.trackingCode.trim() !== "") form.append("tracking_code", input.trackingCode);
  form.append("message", input.message);
  form.append("altcha", input.captcha);
  form.append("locale", input.locale);
  if (input.attachment) form.append("file", input.attachment, wireName(input.attachment.name));
  return form;
}

/**
 * FE-06 on POST /v1/contact-requests. Public: no session, never `credentials`. `x-replay: key`: the
 * caller keeps the key for a retry and takes a new one after `created` or `keyReused`.
 */
export function createApiContact(client: Client): ContactPort {
  return {
    kind: "api",
    async submit(input, key) {
      // The contract wants +216XXXXXXXX. The form's own check lets through exactly what this accepts,
      // so null is a number the form should have refused: say so on the field, send nothing.
      const phone = normalizePhone(input.phone);
      if (phone === null) {
        return { status: "invalid", fields: { phone: "phoneInvalid" }, other: false };
      }
      try {
        const { data, error, response } = await client.POST("/v1/contact-requests", {
          params: { header: { "Idempotency-Key": key } },
          body: {
            type: input.type,
            name: input.name,
            phone,
            email: input.email,
            message: input.message,
            altcha: input.captcha,
            locale: input.locale,
          } satisfies ContactBody,
          bodySerializer: () => formOf(input, phone),
        });
        if (response.status === 201) {
          return data?.reference
            ? {
                status: "created",
                ticketId: data.reference,
                receivedAtUtc: data.received_at,
                receiptEmail: data.receipt_email === true,
              }
            : { status: "unavailable" };
        }
        // Caddy's 413 (a body over its cap) is not the contract's error and has no JSON body.
        if (response.status === 413) {
          return { status: "invalid", fields: { attachment: "attachmentTooLarge" }, other: false };
        }
        const body = asErrorBody(error);
        const fields = body?.error.fields ?? [];
        // The space for contact files is full: the message can still go without its file.
        if (
          response.status === 503 &&
          fields.some((f) => f.name === "file" && f.reason === "storageFull")
        ) {
          return {
            status: "invalid",
            fields: { attachment: "attachmentStorageFull" },
            other: false,
          };
        }
        if (response.status === 429) {
          return { status: "wait", retryAfterSeconds: retryAfter(response) };
        }
        if (response.status === 409 && body?.error.code === "KEY_REUSED") {
          return { status: "keyReused" };
        }
        if (response.status === 400 && body?.error.code === "VALIDATION_FAILED") {
          return invalid(fields);
        }
        if (response.status === 422 && body?.error.code === "RULE_REFUSED") {
          if (fields.some((f) => f.name === "captcha")) return { status: "captchaFailed" };
          if (fields.some((f) => f.name === "tracking_code")) {
            return { status: "invalid", fields: { trackingCode: "trackingInvalid" }, other: false };
          }
          return invalid([]);
        }
        return { status: "unavailable" };
      } catch {
        // A cut, a timeout or a body that is not JSON: the ticket may be open. The port never throws,
        // and the form keeps the key for the retry.
        return { status: "unavailable" };
      }
    },
  };
}
