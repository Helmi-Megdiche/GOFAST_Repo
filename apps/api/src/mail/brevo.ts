import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { NotSentError, ProviderRefusal, type RefusalReason } from "./not-sent.ts";
import { type Email, EmailSender } from "./sender.ts";

const SEND_URL = "https://api.brevo.com/v3/smtp/email";
/** Brevo forgets an idempotency key after 15 minutes. */
const KEY_MS = 15 * 60_000;
/** Longer than the 10 s fetch gives a connection: a server that cannot reach Brevo must read as "never connected", not as "may have left". */
export const SEND_TIMEOUT_MS = 15_000;
/** The request never reached Brevo. */
const NEVER_CONNECTED = new Set([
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
 * The HTML part of the plain text. A link stays text, never `<a>`: Brevo rewrites the anchors to track the clicks, and the link of an
 * invitation holds a secret token.
 */
function html({ text, lang }: Email): string {
  const paragraphs = escapeHtml(text)
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
    .join("");
  const dir = lang === "ar" ? "rtl" : "ltr";
  return `<!DOCTYPE html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"></head><body>${paragraphs}</body></html>`;
}

/** Why Brevo takes no message at all, or null when the answer is about this one. `code` is in lower case. */
function refusalOf(status: number, code: string): RefusalReason | null {
  if (status === 402 || code === "not_enough_credits" || code === "insufficient credits")
    return "quota";
  if (
    status === 401 ||
    status === 403 ||
    [
      "account_under_validation",
      "permission_denied",
      "unauthorized",
      "authentication failed",
    ].includes(code)
  )
    return "refused";
  // a 503 without Brevo's own code may come from a gateway that had already passed the message on
  return status === 429 || (status === 503 && code !== "") ? "busy" : null;
}

/** The e-mails through Brevo's API. Nothing of a message, of the answer's text or of the key is logged. */
export class BrevoEmailSender extends EmailSender {
  private readonly log = new Logger("Brevo");
  /** The keys of the messages that may have left, by `ref`, in this process only. */
  private readonly unsure = new Map<string, { key: string; until: number }>();

  constructor(
    private readonly account: { apiKey: string; from: { email: string; name: string } },
    private readonly transport: typeof fetch = fetch,
    private readonly timeoutMs = SEND_TIMEOUT_MS,
    private readonly now: () => Date = () => new Date(),
  ) {
    super();
  }

  override async send(email: Email): Promise<void> {
    const at = this.now().getTime();
    for (const [ref, kept] of this.unsure) if (kept.until <= at) this.unsure.delete(ref);
    // the same key again, so that Brevo answers "duplicate" instead of sending the message twice
    const kept = this.unsure.get(email.ref);
    const { key, until } = kept ?? { key: randomUUID(), until: at + KEY_MS };
    const mayHaveLeft = () => {
      this.unsure.set(email.ref, { key, until });
      return new Error("e-mail outcome unknown");
    };
    const refused = (reason: RefusalReason) => {
      // a key a refusal may have used up must not make the next try look sent; "busy" comes before the key is read
      if (reason !== "busy") this.unsure.delete(email.ref);
      return new ProviderRefusal(reason);
    };

    let response: Response;
    try {
      response = await this.transport(SEND_URL, {
        method: "POST",
        headers: { "api-key": this.account.apiKey, "content-type": "application/json" },
        body: JSON.stringify({
          sender: this.account.from,
          to: [{ email: email.to }],
          subject: email.subject,
          htmlContent: html(email),
          textContent: email.text,
          headers: {
            idempotencyKey: key,
            ...(email.unsubscribeUrl && {
              "List-Unsubscribe": `<${email.unsubscribeUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            }),
          },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const { name, cause } = error as Error & { cause?: { code?: unknown } };
      const code = typeof cause?.code === "string" ? cause.code : name;
      this.report(undefined, code);
      throw NEVER_CONNECTED.has(code) ? refused("busy") : mayHaveLeft();
    }
    // read in every case, so that the connection is freed; the status says enough when it cannot be
    const answer = await response.text().catch(() => "");
    if (response.ok) {
      this.unsure.delete(email.ref);
      return;
    }
    let code = "";
    try {
      const body = JSON.parse(answer) as { code?: unknown } | null;
      if (typeof body?.code === "string") code = body.code;
    } catch {
      // not JSON
    }
    const known = code.toLowerCase();
    if (known === "duplicate_request" || known === "request already processed") {
      // with the key of an earlier try: that try left
      if (kept) {
        this.unsure.delete(email.ref);
        return;
      }
      this.report(response.status, code);
      throw mayHaveLeft();
    }
    this.report(response.status, code);
    const reason = refusalOf(response.status, known);
    if (reason) throw refused(reason);
    if (response.status >= 400 && response.status < 500) {
      this.unsure.delete(email.ref);
      throw new NotSentError("e-mail refused by the provider");
    }
    throw mayHaveLeft();
  }

  private report(status: number | undefined, code: string): void {
    this.log.warn(
      JSON.stringify({
        event: "email_provider_error",
        status,
        code: /^[A-Za-z_ ]{1,60}$/.test(code) ? code : undefined,
      }),
    );
  }
}
