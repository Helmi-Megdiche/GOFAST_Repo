import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { NotSentError, ProviderRefusal, type RefusalReason } from "./not-sent.ts";
import { html, NEVER_CONNECTED, reportProviderError, SEND_TIMEOUT_MS } from "./provider.ts";
import { type Email, EmailSender } from "./sender.ts";

const SEND_URL = "https://api.brevo.com/v3/smtp/email";
/** Brevo forgets an idempotency key after 15 minutes. */
const KEY_MS = 15 * 60_000;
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
      reportProviderError(this.log, undefined, code);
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
      reportProviderError(this.log, response.status, code);
      throw mayHaveLeft();
    }
    reportProviderError(this.log, response.status, code);
    const reason = refusalOf(response.status, known);
    if (reason) throw refused(reason);
    if (response.status >= 400 && response.status < 500) {
      this.unsure.delete(email.ref);
      throw new NotSentError("e-mail refused by the provider");
    }
    throw mayHaveLeft();
  }
}
