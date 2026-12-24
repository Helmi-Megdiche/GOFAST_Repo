import { Resolver } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import type { LookupFunction, TcpNetConnectOpts } from "node:net";
import { PROVISIONAL } from "../../provisional.ts";
import { isPublicAddress, isWebhookUrl } from "./address.ts";

/** `status`: the HTTP answer, null when there was none. */
export type SendResult = { ok: boolean; status: number | null };

export abstract class WebhookSender {
  /** Never throws: the result says what happened. */
  abstract send(url: string, headers: Record<string, string>, body: string): Promise<SendResult>;
}

type Found = { address: string; family: number }[];

/** Once one kind of address (IPv4 or IPv6) is known, how long the other one is waited for: some name servers never answer for IPv6. */
const OTHER_FAMILY_MS = 500;

/**
 * The addresses of a name, asked over the network (c-ares), never with `dns.lookup`: that one runs in the few threads the whole process
 * shares and cannot be cancelled, so the names of one shop whose name server is dead would hold up every other shop.
 */
export async function resolveName(
  hostname: string,
  signal: AbortSignal,
  servers?: string[],
): Promise<Found> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  if (servers) resolver.setServers(servers);
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  let other: NodeJS.Timeout | undefined;
  try {
    const ask = async (family: 4 | 6): Promise<Found> => {
      const addresses = await (family === 4
        ? resolver.resolve4(hostname)
        : resolver.resolve6(hostname));
      // the question still open is given up a moment later: it then counts as "no address of this kind"
      other ??= setTimeout(cancel, OTHER_FAMILY_MS);
      return addresses.map((address) => ({ address, family }));
    };
    const [v4, v6] = await Promise.allSettled([ask(4), ask(6)]);
    if (v4.status === "rejected" && v6.status === "rejected") throw v4.reason;
    return [v4, v6].flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  } finally {
    clearTimeout(other);
    signal.removeEventListener("abort", cancel);
  }
}

/** How long one address is tried before the next one, when a name has several. */
const CONNECT_ATTEMPT_MS = 2_000;

/** The types of `https.request` leave out this option of the socket, which it passes on. */
type SendOptions = https.RequestOptions & Pick<TcpNetConnectOpts, "autoSelectFamilyAttemptTimeout">;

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
        const options: SendOptions = {
          protocol: "https:",
          hostname,
          path: `${pathname}${search}`,
          method: "POST",
          headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
          agent: false,
          lookup: this.lookup(over.signal),
          // node's 250 ms per address is too short for a far shop that also lists an IPv6 address we cannot reach
          autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS,
        };
        request = send(options, (res) => {
          const status = res.statusCode ?? 0;
          res.destroy();
          end({ ok: status >= 200 && status < 300, status });
        });
        request.on("error", () => end(none));
        request.on("close", () => end(none));
        request.end(body);
      } catch {
        end(none);
      }
    });
  }
}
