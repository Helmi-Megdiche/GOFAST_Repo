import { generateRequestDetails } from "web-push";
import { isPushEndpoint } from "./endpoint.ts";

export type PushMessageIn = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** The JSON the service worker reads; encrypted for this browser before it leaves. */
  payload: string;
  /** Seconds the push service may keep it for a browser that is away. */
  ttl: number;
};
/** `gone`: the subscription is dead and is dropped. `status` is the HTTP answer, 0 when there was none. */
export type PushResult = { outcome: "sent" | "gone" | "failed"; status: number };
export type Vapid = { publicKey: string; privateKey: string; subject: string };

export abstract class PushSender {
  /** Never throws: the outcome says what happened. */
  abstract send(message: PushMessageIn): Promise<PushResult>;
}

/**
 * Web push (RFC 8291 and 8292). `web-push` only builds the encrypted, signed request; the call is our own `fetch`, with no redirect followed
 * (the address was checked, its target would not be) and a short timeout. Nothing of the message or the endpoint is logged or returned.
 */
export class WebPushSender extends PushSender {
  constructor(
    private readonly vapid: Vapid,
    private readonly transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly timeoutMs = 5_000,
  ) {
    super();
  }

  override async send({ endpoint, keys, payload, ttl }: PushMessageIn): Promise<PushResult> {
    if (!isPushEndpoint(endpoint)) return { outcome: "gone", status: 0 };
    try {
      const request = generateRequestDetails({ endpoint, keys }, payload, {
        vapidDetails: this.vapid,
        TTL: ttl,
        urgency: "high",
      });
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers))
        // fetch sets the length itself
        if (name.toLowerCase() !== "content-length") headers[name] = String(value);
      const answer = await this.transport(endpoint, {
        method: "POST",
        headers,
        body: new Uint8Array(request.body!),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await answer.body?.cancel();
      const { status } = answer;
      if (status >= 200 && status < 300) return { outcome: "sent", status };
      return { outcome: status === 404 || status === 410 ? "gone" : "failed", status };
    } catch {
      return { outcome: "failed", status: 0 };
    }
  }
}
