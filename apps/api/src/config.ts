import { normalizePhone } from "@fastgo/domain";
import { BRAND } from "@fastgo/i18n/brand";
import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import { parseSecretKey, parseTotpKey } from "./auth/totp.ts";
import type { StaffAccess } from "./http/door.ts";
import type { Fcm } from "./push/fcm.ts";
import { isVapidPair, isVapidPublicKey } from "./push/vapid.ts";

const port = (fallback: number) => z.coerce.number().int().min(1).max(65535).default(fallback);

/** A header value: printable ASCII only, so that a bad paste stops the start and never the sends. */
const headerKey = z
  .string()
  .regex(/^[!-~]+$/, "no space, line break or control character")
  .optional();

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: port(4000),
  /** Health port of the `ws` process. */
  WS_PORT: port(4001),
  /** Health port of the `worker` process. */
  WORKER_PORT: port(4002),
  HOST: z.string().min(1).default("0.0.0.0"),
  /** WC8: the port of `GET /metrics` in each process (metrics/metrics.ts). Unset: no metrics. */
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /**
   * How many reverse proxies stand between the internet and this process (0 = none). The client
   * address is the one that many hops from the socket in X-Forwarded-For; entries further left are
   * client-written and never read. `true` would trust them all, so it is refused.
   */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  /** Login `fastgo_app` (api) or `fastgo_worker` (worker). No default: a secret. */
  DATABASE_URL: z.string().min(1).optional(),
  /**
   * CMD-11: the worker only. The app login (`fastgo_app`), as which it makes the recurring orders for the customers; with it, AUTH_SECRET
   * and REDIS_URL. Unset or empty: no recurring order is made.
   */
  APP_DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().min(1).optional(),
  /** Key of the HMACs (codes, phones and identifiers in Redis). At least 32 characters. */
  /** #139, PROVISIONAL technical defaults (not business values): per transaction, 0 = not set by the API (the role or database value stays). */
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(0).default(2000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(10000),
  /** The worker's statement limit: its purges work in batches and may run longer than one request. */
  DB_WORKER_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(60000),
  AUTH_SECRET: z.string().min(32).optional(),
  /** T60: `backoffice` = the api and ws let staff in by the VPN and the SSH tunnel only (the door Caddy names, http/door.ts).
   * `any` for a laptop and the tests, refused in production. Unset: `staffDoor`. */
  STAFF_ACCESS: z.enum(["any", "backoffice"]).optional(),
  /** Origins that may write with a session cookie (CSRF). Comma separated, e.g. https://gofast.tn. */
  ALLOWED_ORIGINS: z.string().default(""),
  /** The key of the second-factor secrets (T60): 32 bytes in base64. Required in production; a fake one lives in `.env.example`. */
  TOTP_KEY: z.string().optional(),
  /** XA4 (PRO-07): seals the signing secrets of the webhooks: 32 bytes in base64. Unset: none is created, and the worker sends none. */
  WEBHOOK_SECRET_KEY: z.string().optional(),
  /**
   * XC8 (PRO-08): the Shopify app, all four or none; none: its routes answer 503 and the worker starts no loop for it. The private
   * key is the RSA key (PEM) registered with Shopify, in base64 on one line.
   */
  SHOPIFY_CLIENT_ID: z.string().optional(),
  SHOPIFY_CLIENT_SECRET: z.string().optional(),
  SHOPIFY_KEY_ID: z.string().optional(),
  SHOPIFY_PRIVATE_KEY: z.string().optional(),
  /** The public web origin, for the link of the tracking SMS (https://gofast.tn). Required in production. */
  PUBLIC_WEB_URL: z.string().optional(),
  /** ADM5: the public origin of the back-office, for the link of the staff invitation. Required by the worker in production. */
  PUBLIC_BACKOFFICE_URL: z.string().optional(),
  /** The limit of the public price routes (zone check, quote), per minute and per caller (account if signed in, else address). Same default as before (120): no new value. */
  PRICING_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /** CMD-02: our Photon server (compose service `search`). Unset: the address search answers `available: false`. */
  ADDRESS_SEARCH_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** GH-212: the Google OAuth client ID(s) the ID tokens must be issued for (`aud`), comma separated. Not a secret. Unset: the Google
   * sign-in answers 503. Staging: Helmi's client; production: GOFAST's own (go-live blocker, docs/status.md). */
  GOOGLE_CLIENT_ID: z.string().optional(),
  /** `fake` sends nothing; `textbee` sends through an Android phone, for tests (`requireSms`). Both are refused in production. */
  SMS_PROVIDER: z.enum(["fake", "textbee"]).default("fake"),
  TEXTBEE_API_KEY: headerKey,
  /** The only phones textbee may text, comma separated; any other gets the fake sender. */
  SMS_ALLOWED_PHONES: z.string().default(""),
  /** CLX4: `fake` sends nothing (refused in production); `brevo` or `resend` sends through that API. The next five are the worker's (`requireEmail`). */
  EMAIL_PROVIDER: z.enum(["fake", "brevo", "resend"]).default("fake"),
  BREVO_API_KEY: headerKey,
  RESEND_API_KEY: headerKey,
  EMAIL_FROM_ADDRESS: z.email().optional(),
  EMAIL_FROM_NAME: z
    .string()
    .max(70)
    .regex(/^[^\p{Cc}\u2028\u2029]*$/u, "no line break")
    .default(BRAND.name),
  /**
   * The provider's limit of e-mails a day; unset: 300 (Brevo's free plan), 100 with `resend` (its free plan counts a UTC day, so our
   * rolling 24 hours stay within it). No monthly count of our own: Resend's 3,000 is 30 full days, then a clear `monthly_quota_exceeded`.
   */
  EMAIL_DAILY_LIMIT: z.coerce.number().int().min(1).optional(),
  /** #733, PROVISIONAL: the most SMS the platform sends in 24 hours, whatever causes them. */
  SMS_DAILY_LIMIT: z.coerce.number().int().min(1).default(500),
  /** SUI-07: `off` = SMS only (none for driver left and delivered); `fake` sends nothing and reports every message delivered (refused in production). No provider yet. */
  WHATSAPP_PROVIDER: z.enum(["off", "fake"]).default("off"),
  // SUI-08: the telephony provider of the masked calls. `off` = no call button anywhere. Only the fake exists.
  CALL_PROVIDER: z.enum(["off", "fake"]).default("off"),
  /** INV8 (FIN-03): `off` sends nothing to TTN; `fake` uses an in-memory TTN (refused in production). The real client arrives with TTN's access. */
  TTN_MODE: z.enum(["off", "fake"]).default("off"),
  /** INV8: the invoices issued before this instant are never sent to TTN (the TTN membership opens then). ISO datetime. Required unless TTN_MODE=off. */
  TTN_SEND_FROM: z.iso.datetime({ offset: true }).optional(),
  /** INV8: GOFAST's tax identifier (matricule fiscal) written in the TEIF file. Required unless TTN_MODE=off. */
  TTN_SELLER_TAX_ID: z.string().min(1).optional(),
  /** GH-27: the HMAC key of the ALTCHA challenges (contact form). At least 32 characters. Required by the api process. */
  ALTCHA_HMAC_KEY: z.string().min(32).optional(),
  /** GH-27: the S3-compatible file store (SeaweedFS in infra/compose). Required by the api process. */
  S3_ENDPOINT: z.url().optional(),
  S3_BUCKET: z.string().min(3).max(63).optional(),
  S3_ACCESS_KEY: z.string().min(1).optional(),
  S3_SECRET_KEY: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).default("us-east-1"),
  /** GH-230 (#216): clamd of infra/compose (the `clamav` service). Required by the api process: a photo is stored after a clean scan only. */
  CLAMAV_HOST: z.string().min(1).optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  /** FE-13: web push (VAPID). The three or none; none = push off. The api needs the public key only, the worker all three. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  /** `mailto:` or `https:`: who the push service may write to. */
  VAPID_SUBJECT: z.string().optional(),
  /** APP-04: the Firebase service account of the Android app's push. The three or none; none = off. */
  FCM_PROJECT_ID: z.string().optional(),
  FCM_CLIENT_EMAIL: z.string().optional(),
  /** PEM; line breaks may be written as `\n`, as in the service account's JSON file. */
  FCM_PRIVATE_KEY: z.string().optional(),
});

/**
 * GH-27 (RV-27): the example values of the two new secrets, in every `.env*.example`. They are public (this repository), so production
 * refuses them; env-examples.test.ts checks that every example file uses exactly these.
 */
export const EXAMPLE_ALTCHA_HMAC_KEY = "fake-altcha-hmac-key-change-me-0123456789";
export const EXAMPLE_S3_SECRET_KEY = "fakesecretkey-change-me";
/** XA4: the bytes 32 to 63, the example WEBHOOK_SECRET_KEY, refused by production like the others. */
export const EXAMPLE_WEBHOOK_SECRET_KEY = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";
/** GH-736: the example AUTH_SECRETs, of apps/api/.env.example and of the env examples of infra/compose. */
export const EXAMPLE_AUTH_SECRETS = [
  "fake-local-secret-change-me-0123456789",
  "fake-auth-secret-at-least-32-characters-long",
];

/** GH-736 (T60): an unset STAFF_ACCESS closes the public doors to staff in production and nowhere else. */
export function staffDoor(set: StaffAccess | undefined, nodeEnv: Config["nodeEnv"]): StaffAccess {
  return set ?? (nodeEnv === "production" ? "backoffice" : "any");
}

export type Config = {
  /** INV8 (FIN-03): TTN. `off` starts no loop; `fake` is an in-memory TTN. `sendFrom` and `sellerTaxId` are set when the mode is not `off`. */
  ttn: { mode: "off" | "fake"; sendFrom: Date | undefined; sellerTaxId: string | undefined };
  port: number;
  wsPort: number;
  workerPort: number;
  /** WC8: undefined when metrics are off. */
  metricsPort: number | undefined;
  host: string;
  nodeEnv: "development" | "test" | "production";
  /** Proxy hops to trust; 0 trusts none and `req.ip` is the socket address. */
  trustProxy: number;
  databaseUrl?: string;
  appDatabaseUrl?: string;
  redisUrl?: string;
  authSecret?: string;
  allowedOrigins: string[];
  /** T60: which door staff may use (http/door.ts). */
  staffAccess: StaffAccess;
  totpKey?: Buffer;
  /** XA4: undefined when webhooks are off. */
  webhookSecretKey?: Buffer;
  publicWebUrl?: string;
  /** XC8: undefined when the Shopify app is off. `privateKey` is PEM. */
  shopify?: { clientId: string; clientSecret: string; keyId: string; privateKey: string };
  publicBackofficeUrl?: string;
  /** CMD-02: the search server of the address field; undefined when it is off. */
  addressSearchUrl?: string;
  /** GH-212: the accepted `aud` of Google ID tokens; empty when the Google sign-in is off. */
  googleClientIds: string[];
  smsProvider: "fake" | "textbee";
  /** `requireSms` gives the worker the complete set. */
  sms: { apiKey?: string; allowedPhones: string[] };
  /** SUI-07: WhatsApp first for the tracking notices, SMS as the fallback (none for driver left and delivered); `off` = SMS only. */
  whatsappProvider: "off" | "fake";
  /** SUI-08: masked calls between the customer and the driver; `off` = none. */
  callProvider: "off" | "fake";
  emailProvider: "fake" | "brevo" | "resend";
  /** CLX4: `requireEmail` gives the worker the complete set of the chosen provider. */
  email: {
    brevoApiKey?: string;
    resendApiKey?: string;
    fromAddress?: string;
    fromName: string;
    dailyLimit: number;
  };
  /** #733: the worker's ceiling of SMS a day. */
  smsDailyLimit: number;
  /** #139: the API's lock and statement limits, per transaction (ms, 0 = not set by the API). */
  dbTimeouts: { lockTimeoutMs: number; statementTimeoutMs: number };
  /** #139: the worker's (a longer statement limit). */
  dbWorkerTimeouts: { lockTimeoutMs: number; statementTimeoutMs: number };
  pricingLimitPerMinute: number;
  altchaHmacKey?: string;
  s3: {
    endpoint?: string;
    bucket?: string;
    accessKey?: string;
    secretKey?: string;
    region: string;
  };
  /** GH-230: where clamd listens (INSTREAM over TCP). */
  clamav: { host?: string; port: number };
  /** FE-13: web push; all undefined when it is off. `requireVapid` gives the worker the complete set. */
  vapid: { publicKey?: string; privateKey?: string; subject?: string };
  /** APP-04: the app's push; all undefined when it is off. `requireFcm` gives the worker the complete set. */
  fcm: { projectId?: string; clientEmail?: string; privateKey?: string };
};

/** XC8: all four or none; no value in a message. */
function readShopify(
  clientId?: string,
  clientSecret?: string,
  keyId?: string,
  encoded?: string,
): Config["shopify"] {
  if (!clientId && !clientSecret && !keyId && !encoded) return undefined;
  if (!clientId || !clientSecret || !keyId || !encoded)
    throw new Error(
      "Invalid environment: SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET, SHOPIFY_KEY_ID and SHOPIFY_PRIVATE_KEY go together",
    );
  const privateKey = Buffer.from(encoded, "base64").toString("utf8");
  let type: string | undefined;
  try {
    type = createPrivateKey(privateKey).asymmetricKeyType;
  } catch {
    type = undefined;
  }
  if (type !== "rsa")
    throw new Error(
      "Invalid environment: SHOPIFY_PRIVATE_KEY must be an RSA private key (PEM in base64)",
    );
  return { clientId, clientSecret, keyId, privateKey };
}

/** APP-04: checked here, with no value in a message. The api needs the project id only, the worker all three (`requireFcm`). */
function readFcm(projectId?: string, clientEmail?: string, key?: string): Config["fcm"] {
  // the id is part of the address the worker posts to
  if (projectId !== undefined && !/^[a-z0-9-]+$/.test(projectId)) {
    throw new Error("Invalid environment: FCM_PROJECT_ID is not a Firebase project id");
  }
  if (key === undefined) return { projectId, clientEmail };
  const privateKey = key.replaceAll("\\n", "\n");
  let type: string | undefined;
  try {
    type = createPrivateKey(privateKey).asymmetricKeyType;
  } catch {
    type = undefined;
  }
  if (type !== "rsa") {
    throw new Error("Invalid environment: FCM_PRIVATE_KEY must be an RSA private key (PEM)");
  }
  return { projectId, clientEmail, privateKey };
}

/** Reads the environment once. Throws at start-up, never later. No secret has a default. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // T60: the one setting where empty is not unset. A blank line must not quietly open the back office to every door.
  if (env.STAFF_ACCESS === "") {
    throw new Error("Invalid environment: STAFF_ACCESS: any or backoffice, not an empty value");
  }
  const parsed = Env.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${why}`);
  }
  const e = parsed.data;
  const allowedOrigins = e.ALLOWED_ORIGINS.split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  for (const origin of allowedOrigins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error(`Invalid environment: ALLOWED_ORIGINS: ${origin} is not an origin`);
    }
    if (url.origin !== origin) {
      throw new Error(
        `Invalid environment: ALLOWED_ORIGINS: ${origin} must be an origin (scheme, host, port)`,
      );
    }
  }
  if (e.NODE_ENV === "production" && !e.TOTP_KEY) {
    throw new Error(
      "Invalid environment: TOTP_KEY is required in production (the key of the back-office second factor, T60)",
    );
  }
  let totpKey: Buffer | undefined;
  if (e.TOTP_KEY !== undefined) {
    try {
      totpKey = parseTotpKey(e.TOTP_KEY);
    } catch {
      throw new Error("Invalid environment: TOTP_KEY must be 32 bytes in base64");
    }
  }
  // M3: .env.example holds a FAKE key (the bytes 0 to 31) so that a development machine starts. It is public: production refuses it.
  if (
    e.NODE_ENV === "production" &&
    totpKey?.equals(Buffer.from(Array.from({ length: 32 }, (_, i) => i)))
  ) {
    throw new Error(
      "Invalid environment: TOTP_KEY is the example key of .env.example: set a real one (T60)",
    );
  }
  let webhookSecretKey: Buffer | undefined;
  if (e.WEBHOOK_SECRET_KEY !== undefined) {
    try {
      webhookSecretKey = parseSecretKey(e.WEBHOOK_SECRET_KEY, "WEBHOOK_SECRET_KEY");
    } catch {
      throw new Error("Invalid environment: WEBHOOK_SECRET_KEY must be 32 bytes in base64");
    }
    if (e.NODE_ENV === "production" && e.WEBHOOK_SECRET_KEY === EXAMPLE_WEBHOOK_SECRET_KEY) {
      throw new Error(
        "Invalid environment: WEBHOOK_SECRET_KEY is the example key of .env.example: set a real one (PRO-07)",
      );
    }
  }
  // GH-212 M2: the example client id ("fake-...") of the env examples would answer 401 to every Google sign-in, which reads as a user
  // error. Production refuses it, as it refuses the example TOTP_KEY.
  const googleClientIds = (e.GOOGLE_CLIENT_ID ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (e.NODE_ENV === "production" && googleClientIds.some((id) => id.startsWith("fake-"))) {
    throw new Error(
      "Invalid environment: GOOGLE_CLIENT_ID is the example value of the env files: set the real client id (R103)",
    );
  }
  // GH-27 (RV-27): checked before the fake SMS sender, which production refuses today whatever the rest says.
  if (e.NODE_ENV === "production" && e.ALTCHA_HMAC_KEY === EXAMPLE_ALTCHA_HMAC_KEY) {
    throw new Error(
      "Invalid environment: ALTCHA_HMAC_KEY is the example key of .env.example: set a real one (GH-27)",
    );
  }
  if (e.NODE_ENV === "production" && e.S3_SECRET_KEY === EXAMPLE_S3_SECRET_KEY) {
    throw new Error(
      "Invalid environment: S3_SECRET_KEY is the example key of .env.example: set a real one (GH-27)",
    );
  }
  if (e.NODE_ENV === "production" && EXAMPLE_AUTH_SECRETS.includes(e.AUTH_SECRET ?? "")) {
    throw new Error(
      "Invalid environment: AUTH_SECRET is the example value of the env files: set a real one (GH-736)",
    );
  }
  if (e.NODE_ENV === "production" && e.STAFF_ACCESS === "any") {
    throw new Error(
      "Invalid environment: STAFF_ACCESS=any lets staff in from the public sites and is refused in production (T60): remove it or set backoffice",
    );
  }
  for (const name of ["PUBLIC_WEB_URL", "PUBLIC_BACKOFFICE_URL"] as const) {
    const value = e[name];
    // compose passes an unset variable as an empty string: the same as unset.
    if (!value) continue;
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      url = undefined;
    }
    if (!url || url.origin !== value) {
      throw new Error(
        `Invalid environment: ${name}: ${value} must be an origin (scheme, host, port)`,
      );
    }
    // WA7 (GH-438): both go into links sent to people; here, before the SMS check, so that production names the variable.
    if (e.NODE_ENV === "production" && !value.startsWith("https://")) {
      throw new Error(
        `Invalid environment: ${name}: ${value} is not https:// (refused in production)`,
      );
    }
  }
  // GH-192: the writes that open a session need an allowed Origin, so an empty list locks everybody out, and an http:// origin in production
  // lets a network attacker forge the Origin of the site. Refused at start-up, before the SMS check (which stops every production start until a provider exists).
  if (e.NODE_ENV === "production") {
    if (allowedOrigins.length === 0) {
      throw new Error(
        "Invalid environment: ALLOWED_ORIGINS is required in production (the origins of the website and the back-office, https://...): nobody could sign in",
      );
    }
    const insecure = allowedOrigins.find((o) => !o.startsWith("https://"));
    if (insecure !== undefined) {
      throw new Error(
        `Invalid environment: ALLOWED_ORIGINS: ${insecure} is not https:// (refused in production)`,
      );
    }
  }
  if (e.NODE_ENV === "production" && e.WHATSAPP_PROVIDER === "fake") {
    throw new Error(
      "Invalid environment: WHATSAPP_PROVIDER=fake sends nothing and is refused in production",
    );
  }
  if (e.NODE_ENV === "production" && e.CALL_PROVIDER === "fake") {
    throw new Error(
      "Invalid environment: CALL_PROVIDER=fake rings nobody and is refused in production",
    );
  }
  if (e.NODE_ENV === "production" && e.TTN_MODE === "fake") {
    throw new Error(
      "Invalid environment: TTN_MODE=fake sends nothing to TTN and is refused in production",
    );
  }
  if (e.TTN_MODE !== "off" && (!e.TTN_SEND_FROM || !e.TTN_SELLER_TAX_ID)) {
    throw new Error(
      "Invalid environment: TTN_SEND_FROM and TTN_SELLER_TAX_ID are required unless TTN_MODE=off",
    );
  }
  if (e.NODE_ENV === "production" && e.SMS_PROVIDER === "fake") {
    throw new Error(
      "Invalid environment: SMS_PROVIDER=fake sends nothing and is refused in production",
    );
  }
  if (e.NODE_ENV === "production" && e.SMS_PROVIDER === "textbee") {
    throw new Error(
      "Invalid environment: SMS_PROVIDER=textbee is for tests only and is refused in production (messages pass through one phone and are stored readable at textbee)",
    );
  }
  const allowedPhones = e.SMS_ALLOWED_PHONES.split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const phone = normalizePhone(p);
      // the entry is not put in the message: it is a phone number
      if (!phone) {
        throw new Error(
          "Invalid environment: SMS_ALLOWED_PHONES: an entry is not a Tunisian phone number",
        );
      }
      return phone;
    });
  if (e.NODE_ENV === "production" && e.EMAIL_PROVIDER === "fake") {
    throw new Error(
      "Invalid environment: EMAIL_PROVIDER=fake sends nothing and is refused in production",
    );
  }
  if (e.NODE_ENV === "production" && !e.PUBLIC_WEB_URL) {
    throw new Error(
      "Invalid environment: PUBLIC_WEB_URL is required in production (the link of the tracking SMS)",
    );
  }
  // FE-13: the values are never put in a message. A public key alone is the api process; a private one needs the two others.
  if (e.VAPID_PUBLIC_KEY !== undefined && !isVapidPublicKey(e.VAPID_PUBLIC_KEY)) {
    throw new Error("Invalid environment: VAPID_PUBLIC_KEY must be a P-256 public key (base64url)");
  }
  if (e.VAPID_SUBJECT !== undefined && !/^(mailto:|https:\/\/)\S+$/.test(e.VAPID_SUBJECT)) {
    throw new Error("Invalid environment: VAPID_SUBJECT must be a mailto: or https: address");
  }
  if (e.VAPID_PRIVATE_KEY !== undefined && (!e.VAPID_PUBLIC_KEY || !e.VAPID_SUBJECT)) {
    throw new Error(
      "Invalid environment: VAPID_PUBLIC_KEY and VAPID_SUBJECT are required with VAPID_PRIVATE_KEY",
    );
  }
  if (e.VAPID_PRIVATE_KEY !== undefined && !isVapidPair(e.VAPID_PUBLIC_KEY!, e.VAPID_PRIVATE_KEY)) {
    throw new Error("Invalid environment: VAPID_PRIVATE_KEY is not the key of VAPID_PUBLIC_KEY");
  }
  const shopify = readShopify(
    e.SHOPIFY_CLIENT_ID,
    e.SHOPIFY_CLIENT_SECRET,
    e.SHOPIFY_KEY_ID,
    e.SHOPIFY_PRIVATE_KEY,
  );
  const fcm = readFcm(e.FCM_PROJECT_ID, e.FCM_CLIENT_EMAIL, e.FCM_PRIVATE_KEY);
  return {
    shopify,
    fcm,
    vapid: {
      publicKey: e.VAPID_PUBLIC_KEY,
      privateKey: e.VAPID_PRIVATE_KEY,
      subject: e.VAPID_SUBJECT,
    },
    port: e.PORT,
    wsPort: e.WS_PORT,
    workerPort: e.WORKER_PORT,
    metricsPort: e.METRICS_PORT,
    host: e.HOST,
    nodeEnv: e.NODE_ENV,
    trustProxy: e.TRUST_PROXY,
    databaseUrl: e.DATABASE_URL,
    appDatabaseUrl: e.APP_DATABASE_URL || undefined,
    redisUrl: e.REDIS_URL,
    authSecret: e.AUTH_SECRET,
    allowedOrigins,
    staffAccess: staffDoor(e.STAFF_ACCESS, e.NODE_ENV),
    totpKey,
    webhookSecretKey,
    publicWebUrl: e.PUBLIC_WEB_URL,
    publicBackofficeUrl: e.PUBLIC_BACKOFFICE_URL || undefined,
    addressSearchUrl: e.ADDRESS_SEARCH_URL,
    googleClientIds,
    smsProvider: e.SMS_PROVIDER,
    sms: { apiKey: e.TEXTBEE_API_KEY, allowedPhones },
    whatsappProvider: e.WHATSAPP_PROVIDER,
    callProvider: e.CALL_PROVIDER,
    emailProvider: e.EMAIL_PROVIDER,
    email: {
      brevoApiKey: e.BREVO_API_KEY,
      resendApiKey: e.RESEND_API_KEY,
      fromAddress: e.EMAIL_FROM_ADDRESS,
      fromName: e.EMAIL_FROM_NAME,
      dailyLimit: e.EMAIL_DAILY_LIMIT ?? (e.EMAIL_PROVIDER === "resend" ? 100 : 300),
    },
    smsDailyLimit: e.SMS_DAILY_LIMIT,
    ttn: {
      mode: e.TTN_MODE,
      sendFrom: e.TTN_SEND_FROM ? new Date(e.TTN_SEND_FROM) : undefined,
      sellerTaxId: e.TTN_SELLER_TAX_ID,
    },
    dbTimeouts: {
      lockTimeoutMs: e.DB_LOCK_TIMEOUT_MS,
      statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
    },
    dbWorkerTimeouts: {
      lockTimeoutMs: e.DB_LOCK_TIMEOUT_MS,
      statementTimeoutMs: e.DB_WORKER_STATEMENT_TIMEOUT_MS,
    },
    pricingLimitPerMinute: e.PRICING_LIMIT_PER_MINUTE,
    altchaHmacKey: e.ALTCHA_HMAC_KEY,
    s3: {
      endpoint: e.S3_ENDPOINT,
      bucket: e.S3_BUCKET,
      accessKey: e.S3_ACCESS_KEY,
      secretKey: e.S3_SECRET_KEY,
      region: e.S3_REGION,
    },
    clamav: { host: e.CLAMAV_HOST, port: e.CLAMAV_PORT },
  };
}

/** GH-230: where the api's virus scan listens. Throws at start-up when `CLAMAV_HOST` is missing (no scan, no photo: fail closed). */
export function requireScanner(config: Config): { host: string; port: number } {
  if (!config.clamav.host) throw new Error("Missing environment: CLAMAV_HOST");
  return { host: config.clamav.host, port: config.clamav.port };
}

/** GH-27: what the contact form needs in the `api` process (the captcha key and the file store). Throws at start-up when missing. */
export function requireContact(config: Config): {
  altchaHmacKey: string;
  s3: { endpoint: string; bucket: string; accessKey: string; secretKey: string; region: string };
} {
  const missing = (
    [
      ["ALTCHA_HMAC_KEY", config.altchaHmacKey],
      ["S3_ENDPOINT", config.s3.endpoint],
      ["S3_BUCKET", config.s3.bucket],
      ["S3_ACCESS_KEY", config.s3.accessKey],
      ["S3_SECRET_KEY", config.s3.secretKey],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) throw new Error(`Missing environment: ${missing.join(", ")}`);
  return {
    altchaHmacKey: config.altchaHmacKey as string,
    s3: {
      endpoint: config.s3.endpoint as string,
      bucket: config.s3.bucket as string,
      accessKey: config.s3.accessKey as string,
      secretKey: config.s3.secretKey as string,
      region: config.s3.region,
    },
  };
}

/**
 * ADM5 (RV-27): only the worker builds the link of a staff invitation. In production it does not start without the back-office origin, else
 * the invitations would wait in the outbox with nobody told.
 */
export function requireBackofficeUrl(config: Config): string | undefined {
  if (config.nodeEnv === "production" && !config.publicBackofficeUrl)
    throw new Error(
      "Missing environment: PUBLIC_BACKOFFICE_URL (the link of the staff invitation)",
    );
  if (config.nodeEnv === "production" && !config.publicBackofficeUrl?.startsWith("https://"))
    throw new Error("Invalid environment: PUBLIC_BACKOFFICE_URL must be https in production");
  return config.publicBackofficeUrl;
}

/** The worker's textbee set, undefined with the fake sender. Throws at start-up, naming what is missing, never a value. */
export function requireSms(
  config: Config,
): { apiKey: string; allowedPhones: ReadonlySet<string> } | undefined {
  if (config.smsProvider !== "textbee") return undefined;
  const { apiKey, allowedPhones } = config.sms;
  const missing = [
    !apiKey && "TEXTBEE_API_KEY",
    allowedPhones.length === 0 && "SMS_ALLOWED_PHONES",
  ].filter(Boolean);
  if (!apiKey || missing.length > 0) throw new Error(`Missing environment: ${missing.join(", ")}`);
  return { apiKey, allowedPhones: new Set(allowedPhones) };
}

/** CLX4: the worker's e-mail set, undefined with the fake sender. Throws at start-up, naming what is missing, never a value. */
export function requireEmail(config: Config):
  | {
      provider: "brevo" | "resend";
      apiKey: string;
      from: { email: string; name: string };
      dailyLimit: number;
    }
  | undefined {
  const provider = config.emailProvider;
  if (provider === "fake") return undefined;
  const { fromAddress, fromName, dailyLimit } = config.email;
  const [keyName, apiKey] =
    provider === "resend"
      ? ["RESEND_API_KEY", config.email.resendApiKey]
      : ["BREVO_API_KEY", config.email.brevoApiKey];
  const missing = [!apiKey && keyName, !fromAddress && "EMAIL_FROM_ADDRESS"].filter(Boolean);
  if (!apiKey || !fromAddress) throw new Error(`Missing environment: ${missing.join(", ")}`);
  return { provider, apiKey, from: { email: fromAddress, name: fromName }, dailyLimit };
}

/** FE-13: the worker's VAPID set, undefined when push is off. Part of it set is a start-up error (nothing would be sent). */
export function requireVapid(
  config: Config,
): { publicKey: string; privateKey: string; subject: string } | undefined {
  const { publicKey, privateKey, subject } = config.vapid;
  if (!publicKey && !privateKey && !subject) return undefined;
  if (!publicKey || !privateKey || !subject)
    throw new Error(
      "Missing environment: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT go together",
    );
  return { publicKey, privateKey, subject };
}

/** APP-04: the worker's service account, undefined when the app's push is off. Part of it set is a start-up error. */
export function requireFcm(config: Config): Fcm | undefined {
  const { projectId, clientEmail, privateKey } = config.fcm;
  if (!projectId && !clientEmail && !privateKey) return undefined;
  if (!projectId || !clientEmail || !privateKey)
    throw new Error(
      "Missing environment: FCM_PROJECT_ID, FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY go together",
    );
  return { projectId, clientEmail, privateKey };
}

/** What the `api` and `worker` processes cannot start without. */
export function requireBackends(config: Config): {
  databaseUrl: string;
  redisUrl: string;
  authSecret: string;
  totpKey: Buffer;
} {
  const missing = (
    [
      ["DATABASE_URL", config.databaseUrl],
      ["REDIS_URL", config.redisUrl],
      ["AUTH_SECRET", config.authSecret],
      ["TOTP_KEY", config.totpKey],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) throw new Error(`Missing environment: ${missing.join(", ")}`);
  return {
    databaseUrl: config.databaseUrl as string,
    redisUrl: config.redisUrl as string,
    authSecret: config.authSecret as string,
    totpKey: config.totpKey as Buffer,
  };
}
