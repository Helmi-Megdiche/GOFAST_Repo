import { createPrivateKey, type KeyObject, randomUUID } from "node:crypto";
import { SignJWT } from "jose";

export const API_VERSION = "2026-10";
const TIMEOUT_MS = 10_000;
const MAX_ANSWER = 1_048_576;
const RENEW_BEFORE_MS = 5 * 60_000;

/** Why a call to Shopify failed. It carries a status and nothing of the answer: an answer can hold names. */
export class ShopifyError extends Error {
  constructor(
    readonly kind: "throttled" | "access" | "failed",
    readonly status: number | null = null,
  ) {
    super(`shopify ${kind} ${status ?? ""}`.trim());
    this.name = "ShopifyError";
  }
}

async function read(res: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ANSWER) throw new ShopifyError("failed", res.status);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ShopifyError("failed", res.status);
  }
}

type Answer = {
  data?: Record<string, unknown> | null;
  errors?: { extensions?: { code?: string } }[];
};

/**
 * The Admin API of Shopify with the app's own token (client credentials, signed with the app's private key). No token is stored: it
 * lives in memory until 5 minutes before its end. `fetch` is given, so that a test stands for Shopify.
 */
export class ShopifyClient {
  private readonly key: KeyObject;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly tokens = new Map<string, { token: Promise<string>; until: number }>();

  constructor(
    private readonly d: {
      clientId: string;
      keyId: string;
      privateKey: string;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {
    this.key = createPrivateKey(d.privateKey);
    this.fetch = d.fetch ?? fetch;
    this.now = d.now ?? Date.now;
  }

  private async post(url: string, headers: Record<string, string>, body: string) {
    try {
      const res = await this.fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { status: res.status, answer: null };
      }
      return { status: res.status, answer: await read(res) };
    } catch (error) {
      if (error instanceof ShopifyError) throw error;
      throw new ShopifyError("failed");
    }
  }

  private async askToken(shop: string): Promise<{ value: string; seconds: number }> {
    const url = `https://${shop}/admin/oauth/access_token`;
    const iat = Math.floor(this.now() / 1000);
    const assertion = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: this.d.keyId })
      .setIssuer(this.d.clientId)
      .setSubject(this.d.clientId)
      .setAudience(url)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 60)
      .setJti(randomUUID())
      .sign(this.key);
    const { status, answer } = await this.post(
      url,
      { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.d.clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      }).toString(),
    );
    const given = answer as { access_token?: unknown; expires_in?: unknown } | null;
    if (typeof given?.access_token !== "string")
      throw new ShopifyError(status === 429 ? "throttled" : "failed", status);
    return { value: given.access_token, seconds: Number(given.expires_in) || 0 };
  }

  /** Two callers share one request. */
  private token(shop: string): Promise<string> {
    const kept = this.tokens.get(shop);
    if (kept && kept.until > this.now()) return kept.token;
    const entry = { token: Promise.resolve(""), until: Number.POSITIVE_INFINITY };
    entry.token = this.askToken(shop).then(
      (t) => {
        entry.until = this.now() + t.seconds * 1000 - RENEW_BEFORE_MS;
        return t.value;
      },
      (error: unknown) => {
        this.tokens.delete(shop);
        throw error;
      },
    );
    this.tokens.set(shop, entry);
    return entry.token;
  }

  /** The `data` of one query or mutation. A `userErrors` that is not empty is a failure. */
  async graphql<T>(shop: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const url = `https://${shop}/admin/api/${API_VERSION}/graphql.json`;
    const body = JSON.stringify({ query, variables });
    const send = async () => {
      const token = this.token(shop);
      const res = await this.post(
        url,
        { "content-type": "application/json", "x-shopify-access-token": await token },
        body,
      );
      if (res.status === 401 && this.tokens.get(shop)?.token === token) this.tokens.delete(shop);
      return res;
    };
    let res = await send();
    if (res.status === 401) res = await send();
    if (res.status === 429) throw new ShopifyError("throttled", 429);
    const answer = res.answer as Answer | null;
    const codes = answer?.errors?.map((e) => e.extensions?.code) ?? [];
    if (codes.includes("THROTTLED")) throw new ShopifyError("throttled", res.status);
    if (codes.includes("ACCESS_DENIED")) throw new ShopifyError("access", res.status);
    if (!answer?.data || codes.length > 0) throw new ShopifyError("failed", res.status);
    for (const value of Object.values(answer.data)) {
      const errors = (value as { userErrors?: unknown[] } | null)?.userErrors;
      if (errors && errors.length > 0) throw new ShopifyError("failed", res.status);
    }
    return answer.data as T;
  }
}
