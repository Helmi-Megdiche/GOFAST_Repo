import { createHmac, timingSafeEqual } from "node:crypto";
import { jwtVerify } from "jose";
import type { Keys } from "../../auth/crypto.ts";
import type { RateLimiter } from "../../auth/rate-limit.ts";
import { ApiError } from "../../http/errors.ts";
import { ShopifyTokens } from "../../http/session.ts";
import { PROVISIONAL } from "../../provisional.ts";

export const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

export type ShopifyApp = { clientId: string; clientSecret: string };

/** The shop of an App Bridge ID token (`Authorization: Bearer`), or null. Nothing of the token is logged. */
export async function shopOfToken(
  authorization: string | undefined,
  app: ShopifyApp,
  at: Date,
): Promise<string | null> {
  const token = /^bearer +([A-Za-z0-9_.-]{1,4000})$/i.exec(authorization ?? "")?.[1];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(app.clientSecret), {
      algorithms: ["HS256"],
      audience: app.clientId,
      clockTolerance: 10,
      currentDate: at,
      requiredClaims: ["exp", "nbf", "iss", "dest"],
    });
    const { dest, iss } = payload;
    if (typeof dest !== "string" || !dest.startsWith("https://")) return null;
    const shop = dest.slice("https://".length);
    return SHOP_DOMAIN.test(shop) && iss === `https://${shop}/admin` ? shop : null;
  } catch {
    return null;
  }
}

/** `X-Shopify-Hmac-Sha256`: the HMAC of the raw bytes with the app's secret, in base64. */
export function webhookSigned(
  raw: Buffer | undefined,
  header: string | undefined,
  secret: string,
): boolean {
  if (!raw || !header) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("base64"));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The shop of a request of the page, with its limit of requests (PROVISIONAL). No app set up: 503. */
export class ShopifyTokenResolver extends ShopifyTokens {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      app: ShopifyApp | undefined;
      limiter: Pick<RateLimiter, "hit">;
      keys: Pick<Keys, "mac">;
      now?: () => Date;
    },
  ) {
    super();
    this.now = d.now ?? (() => new Date());
  }

  override async resolve(authorization: string | undefined): Promise<{ shop: string } | null> {
    if (!this.d.app) throw new ApiError("PROVIDER_UNAVAILABLE");
    const shop = await shopOfToken(authorization, this.d.app, this.now());
    if (!shop) return null;
    const { limit, windowMs } = PROVISIONAL.shopifyRequests;
    const r = await this.d.limiter.hit(
      `rl:shopify:${this.d.keys.mac("shopify", shop)}`,
      limit,
      windowMs,
    );
    if (!r.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    return { shop };
  }
}
