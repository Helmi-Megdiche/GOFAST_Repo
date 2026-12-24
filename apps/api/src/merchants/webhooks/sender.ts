import { Resolver } from "node:dns/promises";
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

type Found = { address: string; family: number }[];

/**
 * The addresses of a name, asked over the network (c-ares), never with `dns.lookup`: that one runs in the few threads the whole process
 * shares and cannot be cancelled, so the names of one shop whose name server is dead would hold up every other shop.
 */
export async function resolveName(
  hostname: string,
  signal: AbortSignal,
  servers?: string[],
): Promise<Found> {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  if (servers) resolver.setServers(servers);
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const [v4, v6] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    if (v4.status === "rejected" && v6.status === "rejected") throw v4.reason;
    return [
      ...(v4.status === "fulfilled" ? v4.value : []).map((address) => ({ address, family: 4 })),
      ...(v6.status === "fulfilled" ? v6.value : []).map((address) => ({ address, family: 6 })),
    ];
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export type WebhookSenderDeps = {
  /** Given a signal that ends with the send. */
  resolve?: (hostname: string, signal: AbortSignal) => Promise<Found>;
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

  private lookup(signal: AbortSignal): LookupFunction {
    const resolve = this.d.resolve ?? resolveName;
    const isPublic = this.d.isPublic ?? isPublicAddress;
    return (hostname, options, callback) =>
      void resolve(hostname, signal).then(
        (found) => {
          if (found.length === 0 || !found.every((a) => isPublic(a.address)))
            return callback(new Error("address refused"), "");
          if (options.all) callback(null, found);
          else callback(null, found[0]!.address, found[0]!.family);
        },
        (error: NodeJS.ErrnoException) => callback(error, ""),
      );
  }

  override send(url: string, headers: Record<string, string>, body: string): Promise<SendResult> {
    const none: SendResult = { ok: false, status: null };
    // an IP address as the host would skip the lookup: `isWebhookUrl` refuses it
    if (!isWebhookUrl(url)) return Promise.resolve(none);
    const { hostname, pathname, search } = new URL(url);
    return new Promise((done) => {
      let request: ClientRequest | undefined;
      let timer: NodeJS.Timeout | undefined;
      const over = new AbortController();
      const end = (result: SendResult) => {
        over.abort();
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
            lookup: this.lookup(over.signal),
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
