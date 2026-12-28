import { Logger } from "@nestjs/common";
import { NEVER_CONNECTED, SEND_TIMEOUT_MS } from "../mail/provider.ts";
import { NotSentError, ProviderRefusal, type RefusalReason } from "../mail/not-sent.ts";
import { PROVISIONAL } from "../provisional.ts";
import { SmsSender } from "./sms.ts";

const SEND_URL = "https://api.textbee.dev/api/v1/gateway/send-sms";

type Answer = { data?: { success?: unknown }; error?: unknown; message?: unknown };

/** The JSON object of an answer, or null. */
function parse(text: string): Answer | null {
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === "object" && !Array.isArray(body) ? (body as Answer | null) : null;
  } catch {
    return null;
  }
}

/**
 * The SMS through textbee.dev (an Android phone as the gateway), for tests. "Sent" means accepted: while the phone is off the message
 * waits there, with no expiry. The idempotency key is always the `ref`: textbee keeps it 24 h, answers the same key and body as the
 * first time without sending, and frees it after a failure before any message left. So a retry never sends twice, even after a crash.
 * Nothing of a message, of textbee's text or of the key is logged.
 */
export class TextbeeSmsSender extends SmsSender {
  private readonly log = new Logger("Textbee");
  /** The last refusal: until then textbee is not called (the worker's loops look every few seconds). */
  private paused?: { until: number; reason: RefusalReason };

  constructor(
    private readonly apiKey: string,
    private readonly transport: typeof fetch = fetch,
    private readonly timeoutMs = SEND_TIMEOUT_MS,
    private readonly now: () => Date = () => new Date(),
  ) {
    super();
  }

  override held(): boolean {
    return !!this.paused && this.now().getTime() < this.paused.until;
  }

  override async send(phone: string, text: string, ref: string): Promise<void> {
    if (this.held()) throw new ProviderRefusal(this.paused!.reason);
    const refused = (reason: RefusalReason) => {
      const { quotaMs, otherMs } = PROVISIONAL.smsPause;
      const ms = reason === "quota" ? quotaMs : otherMs;
      this.paused = { until: this.now().getTime() + ms, reason };
      return new ProviderRefusal(reason);
    };
    const unknown = () => new Error("sms outcome unknown");

    let response: Response;
    try {
      response = await this.transport(SEND_URL, {
        method: "POST",
        headers: {
          "x-api-key": this.apiKey,
          "content-type": "application/json",
          "user-agent": "GOFAST-API/1",
          "idempotency-key": ref,
        },
        body: JSON.stringify({ recipients: [phone], message: text }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const { name, cause } = error as Error & { cause?: { code?: unknown } };
      const code = typeof cause?.code === "string" ? cause.code : name;
      this.report(undefined, code);
      throw NEVER_CONNECTED.has(code) ? refused("busy") : unknown();
    }
    // read in every case, so that the connection is freed
    const body = parse(await response.text().catch(() => ""));
    const { status } = response;
    if (response.ok && body && body.data?.success !== false) return;
    this.report(status);
    // The key was used with another text (a retry mints a new link): an earlier try of this row reached textbee, and its SMS most
    // likely left. Not certain, but a second SMS is worse than none (R102).
    if (status === 422) return;
    if (status === 401 || status === 403 || status === 404) throw refused("refused");
    if (status === 429) throw refused("quota");
    if (status === 503) {
      // without textbee's own words it may come from a gateway that had already passed the message on
      if (typeof body?.error === "string" || typeof body?.message === "string")
        throw refused("busy");
      throw unknown();
    }
    // 409: an earlier request with this key still runs, or stopped half way
    if (status < 400 || status >= 500 || status === 409) throw unknown();
    if (status === 400) {
      const why = `${String(body?.error)} ${String(body?.message)}`.toLowerCase();
      // no enabled device, or the account's e-mail is not verified: no message can leave
      if (!why.includes("recipient") && (why.includes("device") || why.includes("email")))
        throw refused("refused");
    }
    throw new NotSentError("sms refused by the provider");
  }

  private report(status: number | undefined, code?: string): void {
    this.log.warn(
      JSON.stringify({
        event: "sms_provider_error",
        status,
        code: code && /^[A-Za-z_]{1,60}$/.test(code) ? code : undefined,
      }),
    );
  }
}
