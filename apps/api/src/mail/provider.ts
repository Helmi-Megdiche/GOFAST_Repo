import type { Logger } from "@nestjs/common";
import type { Email } from "./sender.ts";

// What the senders of the real providers (brevo.ts, resend.ts) share.

/** Longer than the 10 s fetch gives a connection: a server that cannot reach the provider must read as "never connected", not as "may have left". */
export const SEND_TIMEOUT_MS = 15_000;
/** The request never reached the provider. */
export const NEVER_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/**
 * The HTML part of the plain text. A link stays text, never `<a>`: Brevo rewrites the anchors to track the clicks (so does Resend when
 * click tracking is on for the domain), and the link of an invitation holds a secret token.
 */
export function html({ text, lang }: Email): string {
  const paragraphs = escapeHtml(text)
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
    .join("");
  const dir = lang === "ar" ? "rtl" : "ltr";
  return `<!DOCTYPE html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"></head><body>${paragraphs}</body></html>`;
}

/** The one log line of a failed send: the status, and the provider's code only when it cannot hold personal data. */
export function reportProviderError(log: Logger, status: number | undefined, code: string): void {
  log.warn(
    JSON.stringify({
      event: "email_provider_error",
      status,
      code: /^[A-Za-z_ ]{1,60}$/.test(code) ? code : undefined,
    }),
  );
}
