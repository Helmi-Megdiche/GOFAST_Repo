import { Logger } from "@nestjs/common";
import { NotSentError, ProviderRefusal, type RefusalReason } from "./not-sent.ts";
import { html, NEVER_CONNECTED, reportProviderError, SEND_TIMEOUT_MS } from "./provider.ts";
import { type Email, EmailSender } from "./sender.ts";

const SEND_URL = "https://api.resend.com/emails";
/** Resend keeps an idempotency key 24 hours. */
const KEY_MS = 24 * 60 * 60_000;

/** What this process remembers of a `ref` that was not sent. */
type Kept = { refusals: number; unsure: boolean; until: number };

/** `"name" <address>`, the name as an RFC 5322 quoted-string. */
const mailbox = ({ name, email }: { name: string; email: string }): string =>
  `"${name.replace(/[\\"]/g, "\\$&")}" <${email}>`;

/** The e-mails through Resend's API. Nothing of a message, of the answer's text or of the key is logged. */
export class ResendEmailSender extends EmailSender {
  private readonly log = new Logger("Resend");
  private readonly kept = new Map<string, Kept>();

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
    for (const [ref, kept] of this.kept) if (kept.until <= at) this.kept.delete(ref);
    const kept = this.kept.get(email.ref);
    const refusals = kept?.refusals ?? 0;
    // From the row's id, so that even a worker that crashed sends the same key again and Resend sends nothing twice. A new key after a
    // refusal, which Resend may replay for the old one.
    const key = refusals ? `${email.ref}/${refusals}` : email.ref;
    const mayHaveLeft = () => {
      const until = kept?.unsure ? kept.until : at + KEY_MS;
      this.kept.set(email.ref, { refusals, unsure: true, until });
      return new Error("e-mail outcome unknown");
    };
    // once a message may have left, its key never changes: a later refusal may come before Resend reads the key
    const countRefusal = () => {
      if (!kept?.unsure)
        this.kept.set(email.ref, { refusals: refusals + 1, unsure: false, until: at + KEY_MS });
    };
    const refused = (reason: RefusalReason) => {
      if (reason !== "busy") countRefusal();
      return new ProviderRefusal(reason);
    };
    const notThisOne = () => {
      countRefusal();
      return new NotSentError("e-mail refused by the provider");
    };

    let response: Response;
    try {
      response = await this.transport(SEND_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.account.apiKey}`,
          "content-type": "application/json",
          // Resend refuses a request without one (403, code 1010)
          "user-agent": "GOFAST-API/1",
          "idempotency-key": key,
        },
        body: JSON.stringify({
          from: mailbox(this.account.from),
          to: [email.to],
          subject: email.subject,
          html: html(email),
          text: email.text,
          ...(email.unsubscribeUrl && {
            headers: {
              "List-Unsubscribe": `<${email.unsubscribeUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          }),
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
    const { status } = response;
    if (response.ok) {
      this.kept.delete(email.ref);
      return;
    }
    let code = "";
    let badKey = false;
    try {
      const body = JSON.parse(answer) as { name?: unknown; message?: unknown } | null;
      if (typeof body?.name === "string") code = body.name;
      // a key of the wrong shape is a 400 with the name of a bad field: only the text, never logged, tells them apart
      badKey = typeof body?.message === "string" && /api key/i.test(body.message);
    } catch {
      // not JSON
    }
    const known = code.toLowerCase();
    reportProviderError(this.log, status, code);
    // this row's e-mail was already taken with another text in the last 24 hours: never a second one
    if (status === 409 && known === "invalid_idempotent_request") {
      this.kept.delete(email.ref);
      return;
    }
    if (status === 429)
      throw refused(
        known === "daily_quota_exceeded" || known === "monthly_quota_exceeded" ? "quota" : "busy",
      );
    // without a verified domain (resend.dev) Resend takes the account owner's address only: about this recipient, not the account
    if (
      status === 403 &&
      known === "validation_error" &&
      /@resend\.dev$/i.test(this.account.from.email)
    )
      throw notThisOne();
    if (status === 401 || status === 403 || (status === 400 && badKey)) throw refused("refused");
    // a 503 without Resend's own code may come from a gateway that had already passed the message on
    if (status === 503 && code !== "") throw refused("busy");
    // another 409 says a request with this key is still running
    if (status >= 400 && status < 500 && status !== 409) throw notThisOne();
    throw mayHaveLeft();
  }
}
