import { lookup as dnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { PROVISIONAL } from "../../provisional.ts";
import { isPublicAddress, isWebhookUrl } from "./address.ts";

/** `status`: the HTTP answer, null when there was none. */
export type SendResult = { ok: boolean; status: number | null };

export abstract class WebhookSender {
  /** Never throws: the result says what happened. */
  abstract send(url: string, headers: Record<string, string>, body: string): Promise<SendResult>;
}

export type WebhookSenderDeps = {
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  isPublic?: (address: string) => boolean;
  request?: (
    options: https.RequestOptions,
    onResponse: (res: IncomingMessage) => void,
  ) => ClientRequest;
  timeoutMs?: number;
};

/**
 * PRO-07: one POST to a merchant's address. The name is resolved by our own `lookup`, which refuses it if ANY of its addresses is not public
 * and gives the socket the checked ones, so it connects to exactly what was checked (no DNS rebinding). No redirect is followed, no
 * connection is reused, TLS is verified, one timeout covers DNS, connection and answer, and the body of the answer is never read.
 */
export class HttpsWebhookSender extends WebhookSender {
  constructor(private readonly d: WebhookSenderDeps = {}) {
    super();
  }

  private readonly lookup: LookupFunction = (hostname, options, callback) => {
    const resolve = this.d.resolve ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
    const isPublic = this.d.isPublic ?? isPublicAddress;
    resolve(hostname).then(
      (found) => {
        if (found.length === 0 || !found.every((a) => isPublic(a.address)))
          return callback(new Error("address refused"), "");
        if (options.all) callback(null, found);
        else callback(null, found[0]!.address, found[0]!.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, ""),
    );
  };

  override send(url: string, headers: Record<string, string>, body: string): Promise<SendResult> {
    const none: SendResult = { ok: false, status: null };
    // an IP address as the host would skip the lookup: `isWebhookUrl` refuses it
    if (!isWebhookUrl(url)) return Promise.resolve(none);
    const { hostname, pathname, search } = new URL(url);
    return new Promise((done) => {
      let request: ClientRequest | undefined;
      let timer: NodeJS.Timeout | undefined;
      const end = (result: SendResult) => {
        clearTimeout(timer);
        request?.destroy();
        done(result);
      };
      try {
        timer = setTimeout(() => end(none), this.d.timeoutMs ?? PROVISIONAL.webhookTimeoutMs);
        const send = this.d.request ?? https.request;
        request = send(
          {
            protocol: "https:",
            hostname,
            path: `${pathname}${search}`,
            method: "POST",
            headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
            agent: false,
            lookup: this.lookup,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            res.destroy();
            end({ ok: status >= 200 && status < 300, status });
          },
        );
        request.on("error", () => end(none));
        request.on("close", () => end(none));
        request.end(body);
      } catch {
        end(none);
      }
    });
  }
}
