import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EXAMPLE_ALTCHA_HMAC_KEY,
  EXAMPLE_AUTH_SECRETS,
  EXAMPLE_S3_SECRET_KEY,
  loadConfig,
  requireEmail,
  requireSms,
  requireBackends,
  requireContact,
  requireScanner,
  requireBackofficeUrl,
  staffDoor,
} from "./config.ts";

describe("loadConfig", () => {
  it("has defaults", () => {
    expect(loadConfig({})).toMatchObject({
      port: 4000,
      wsPort: 4001,
      workerPort: 4002,
      trustProxy: 0,
    });
  });
  it("WC8: METRICS_PORT is off when missing or empty, else a port", () => {
    expect(loadConfig({}).metricsPort).toBeUndefined();
    expect(loadConfig({ METRICS_PORT: "" }).metricsPort).toBeUndefined();
    expect(loadConfig({ METRICS_PORT: "9464" }).metricsPort).toBe(9464);
    for (const bad of ["0", "65536", "1.5", "many"])
      expect(() => loadConfig({ METRICS_PORT: bad })).toThrow(/METRICS_PORT/);
  });
  it("#139: the database limits default to 2 s lock, 10 s statement, 60 s for the worker (PROVISIONAL); 0 turns one off", () => {
    expect(loadConfig({})).toMatchObject({
      dbTimeouts: { lockTimeoutMs: 2000, statementTimeoutMs: 10000 },
      dbWorkerTimeouts: { lockTimeoutMs: 2000, statementTimeoutMs: 60000 },
    });
    expect(
      loadConfig({ DB_LOCK_TIMEOUT_MS: "0", DB_STATEMENT_TIMEOUT_MS: "1500" }).dbTimeouts,
    ).toEqual({
      lockTimeoutMs: 0,
      statementTimeoutMs: 1500,
    });
    expect(() => loadConfig({ DB_LOCK_TIMEOUT_MS: "-1" })).toThrow();
  });

  it("reads TRUST_PROXY as a number of proxy hops", () => {
    expect(loadConfig({ TRUST_PROXY: "1" }).trustProxy).toBe(1);
    expect(loadConfig({ TRUST_PROXY: "2" }).trustProxy).toBe(2);
  });
  it("GH-161 point 5: PRICING_LIMIT_PER_MINUTE keeps the old 120 when unset and is a positive whole number", () => {
    expect(loadConfig({}).pricingLimitPerMinute).toBe(120);
    expect(loadConfig({ PRICING_LIMIT_PER_MINUTE: "30" }).pricingLimitPerMinute).toBe(30);
    for (const bad of ["0", "-1", "1.5", "many"])
      expect(() => loadConfig({ PRICING_LIMIT_PER_MINUTE: bad })).toThrow(
        /PRICING_LIMIT_PER_MINUTE/,
      );
  });
  it("refuses TRUST_PROXY=true (trusts every hop), a bad port and a bad NODE_ENV at start-up", () => {
    expect(() => loadConfig({ TRUST_PROXY: "true" })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ TRUST_PROXY: "-1" })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ PORT: "99999" })).toThrow(/PORT/);
    expect(() => loadConfig({ NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
  });
  it("reads the origins list and refuses a value that is not an origin", () => {
    expect(
      loadConfig({ ALLOWED_ORIGINS: "https://gofast.example, http://localhost:3000" })
        .allowedOrigins,
    ).toEqual(["https://gofast.example", "http://localhost:3000"]);
    expect(loadConfig({}).allowedOrigins).toEqual([]);
    expect(() => loadConfig({ ALLOWED_ORIGINS: "gofast.example" })).toThrow(/ALLOWED_ORIGINS/);
    expect(() => loadConfig({ ALLOWED_ORIGINS: "https://gofast.example/path" })).toThrow(
      /ALLOWED_ORIGINS/,
    );
  });
  it("GH-22 R903: PUBLIC_WEB_URL (the link of the tracking SMS) is an origin, optional in dev, required in production", () => {
    expect(loadConfig({}).publicWebUrl).toBeUndefined();
    expect(loadConfig({ PUBLIC_WEB_URL: "https://gofast.example" }).publicWebUrl).toBe(
      "https://gofast.example",
    );
    expect(() => loadConfig({ PUBLIC_WEB_URL: "gofast.example" })).toThrow(/PUBLIC_WEB_URL/);
    expect(() => loadConfig({ PUBLIC_WEB_URL: "https://gofast.example/fr" })).toThrow(
      /PUBLIC_WEB_URL/,
    );
    // TOTP_KEY is checked first in production (GH-25), so it is given here: this line is about the fake SMS sender.
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        ALLOWED_ORIGINS: "https://gofast.example",
        SMS_PROVIDER: "fake",
        TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
      }),
    ).toThrow(/SMS_PROVIDER/);
  });
  it("WA7 GH-438: production refuses an http:// PUBLIC_WEB_URL or PUBLIC_BACKOFFICE_URL; development accepts both", () => {
    const prod = {
      NODE_ENV: "production",
      TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
      ALLOWED_ORIGINS: "https://gofast.example",
    };
    for (const name of ["PUBLIC_WEB_URL", "PUBLIC_BACKOFFICE_URL"]) {
      expect(() => loadConfig({ ...prod, [name]: "http://gofast.example" })).toThrow(
        `Invalid environment: ${name}: http://gofast.example is not https:// (refused in production)`,
      );
      // CONTROL: https and empty (unset) pass this check (the next refusal is the fake SMS sender)
      for (const ok of ["https://gofast.example", ""])
        expect(() => loadConfig({ ...prod, [name]: ok })).toThrow(/SMS_PROVIDER/);
      expect(() => loadConfig({ [name]: "http://localhost:3000" })).not.toThrow();
    }
  });
  it("SUI-07: WHATSAPP_PROVIDER is off by default, takes fake, and production refuses fake", () => {
    expect(loadConfig({}).whatsappProvider).toBe("off");
    expect(loadConfig({ WHATSAPP_PROVIDER: "fake" }).whatsappProvider).toBe("fake");
    expect(() => loadConfig({ WHATSAPP_PROVIDER: "meta" })).toThrow(/WHATSAPP_PROVIDER/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        WHATSAPP_PROVIDER: "fake",
        ALLOWED_ORIGINS: "https://gofast.example",
        TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
      }),
    ).toThrow(/WHATSAPP_PROVIDER/);
  });

  it("SUI-08: CALL_PROVIDER is off by default, takes fake, and production refuses fake", () => {
    expect(loadConfig({}).callProvider).toBe("off");
    expect(loadConfig({ CALL_PROVIDER: "fake" }).callProvider).toBe("fake");
    expect(() => loadConfig({ CALL_PROVIDER: "twilio" })).toThrow(/CALL_PROVIDER/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        CALL_PROVIDER: "fake",
        ALLOWED_ORIGINS: "https://gofast.example",
        TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
      }),
    ).toThrow(/CALL_PROVIDER/);
  });
  it("CMD-11: APP_DATABASE_URL is the worker's second login, unset by default", () => {
    expect(loadConfig({}).appDatabaseUrl).toBeUndefined();
    expect(loadConfig({ APP_DATABASE_URL: "" }).appDatabaseUrl).toBeUndefined();
    expect(loadConfig({ APP_DATABASE_URL: "postgres://x" }).appDatabaseUrl).toBe("postgres://x");
  });
  it("INV8 FIN-03: TTN_MODE is off by default, fake needs the send date and the tax id, and production refuses fake", () => {
    expect(loadConfig({}).ttn).toEqual({
      mode: "off",
      sendFrom: undefined,
      sellerTaxId: undefined,
    });
    expect(() => loadConfig({ TTN_MODE: "fake" })).toThrow(/TTN_SEND_FROM/);
    expect(() =>
      loadConfig({ TTN_MODE: "fake", TTN_SEND_FROM: "2027-01-01T00:00:00+01:00" }),
    ).toThrow(/TTN_SELLER_TAX_ID/);
    expect(() =>
      loadConfig({ TTN_MODE: "fake", TTN_SEND_FROM: "soon", TTN_SELLER_TAX_ID: "x" }),
    ).toThrow();
    const ok = {
      TTN_MODE: "fake",
      TTN_SEND_FROM: "2027-01-01T00:00:00+01:00",
      TTN_SELLER_TAX_ID: "0000000AAA000",
    };
    expect(loadConfig(ok).ttn).toEqual({
      mode: "fake",
      sendFrom: new Date("2026-12-31T23:00:00Z"),
      sellerTaxId: "0000000AAA000",
    });
    expect(() =>
      loadConfig({
        ...ok,
        NODE_ENV: "production",
        ALLOWED_ORIGINS: "https://gofast.example",
        TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
      }),
    ).toThrow(/TTN_MODE/);
  });
  it("refuses a short AUTH_SECRET", () => {
    expect(() => loadConfig({ AUTH_SECRET: "short" })).toThrow(/AUTH_SECRET/);
  });
  it("GH-25 T60: the STAFF_SIGNIN switch is gone: staff sign in on their own route, with a second factor", () => {
    expect("staffSignIn" in loadConfig({ STAFF_SIGNIN: "true" })).toBe(false);
  });
  it("GH-25 T60: TOTP_KEY is 32 bytes in base64, wherever it is given", () => {
    const key = Buffer.alloc(32, 5).toString("base64");
    expect(loadConfig({ TOTP_KEY: key }).totpKey?.equals(Buffer.alloc(32, 5))).toBe(true);
    expect(loadConfig({}).totpKey).toBeUndefined();
    expect(() => loadConfig({ TOTP_KEY: Buffer.alloc(31, 5).toString("base64") })).toThrow(
      /TOTP_KEY/,
    );
    expect(() => loadConfig({ TOTP_KEY: "nope" })).toThrow(/TOTP_KEY/);
  });
  it("GH-25 T60: production without TOTP_KEY throws, before anything else is checked", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      /TOTP_KEY is required in production/,
    );
  });
  it("GH-25 M3: production refuses the example TOTP_KEY of .env.example (the bytes 0 to 31), and development accepts it", () => {
    const example = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64");
    const prod = {
      NODE_ENV: "production",
      ALLOWED_ORIGINS: "https://gofast.example",
      SMS_PROVIDER: "fake",
      PUBLIC_WEB_URL: "https://gofast.example",
    } as const;
    expect(() => loadConfig({ ...prod, TOTP_KEY: example })).toThrow(/TOTP_KEY.*example/i);
    // CONTROL: any other 32-byte key passes that check (the next refusal is the fake SMS sender, which is not about the key).
    expect(() => loadConfig({ ...prod, TOTP_KEY: Buffer.alloc(32, 5).toString("base64") })).toThrow(
      /SMS_PROVIDER/,
    );
    expect(
      loadConfig({ TOTP_KEY: example }).totpKey?.equals(
        Buffer.from(Array.from({ length: 32 }, (_, i) => i)),
      ),
    ).toBe(true);
  });
  it("GH-212 M2: production refuses a GOOGLE_CLIENT_ID that starts with fake-, in any entry of the list; development accepts it", () => {
    const prod = {
      NODE_ENV: "production",
      SMS_PROVIDER: "fake",
      PUBLIC_WEB_URL: "https://gofast.example",
      ALLOWED_ORIGINS: "https://gofast.example",
      TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
    } as const;
    const fake = "fake-client-id.apps.googleusercontent.com";
    expect(() => loadConfig({ ...prod, GOOGLE_CLIENT_ID: fake })).toThrow(/GOOGLE_CLIENT_ID/);
    expect(() =>
      loadConfig({ ...prod, GOOGLE_CLIENT_ID: `real.apps.googleusercontent.com, ${fake}` }),
    ).toThrow(/GOOGLE_CLIENT_ID/);
    // CONTROL: a real id passes that check (the next refusal is the fake SMS sender); unset passes too (503 at sign-in, optional setting)
    expect(() =>
      loadConfig({ ...prod, GOOGLE_CLIENT_ID: "real.apps.googleusercontent.com" }),
    ).toThrow(/SMS_PROVIDER/);
    expect(() => loadConfig({ ...prod })).toThrow(/SMS_PROVIDER/);
    expect(loadConfig({ GOOGLE_CLIENT_ID: fake }).googleClientIds).toEqual([fake]);
  });
  it("GH-25: the api cannot start without TOTP_KEY", () => {
    const base = loadConfig({
      DATABASE_URL: "postgres://x",
      REDIS_URL: "redis://x",
      AUTH_SECRET: "s".repeat(40),
    });
    expect(() => requireBackends(base)).toThrow(/TOTP_KEY/);
    expect(requireBackends({ ...base, totpKey: Buffer.alloc(32, 1) }).totpKey).toHaveLength(32);
  });
  it("CLX1: the e-mail provider is `fake` (the only one) by default, and another value is refused", () => {
    expect(loadConfig({}).emailProvider).toBe("fake");
    expect(loadConfig({ EMAIL_PROVIDER: "fake" }).emailProvider).toBe("fake");
    expect(() => loadConfig({ EMAIL_PROVIDER: "smtp" })).toThrow(/EMAIL_PROVIDER/);
  });
  it("refuses the fake SMS sender in production", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        ALLOWED_ORIGINS: "https://gofast.example",
        TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
      }),
    ).toThrow(/SMS_PROVIDER/);
  });
  it("GH-192 S3: production refuses an empty or http:// ALLOWED_ORIGINS; development accepts both", () => {
    const prod = { NODE_ENV: "production", TOTP_KEY: Buffer.alloc(32, 5).toString("base64") };
    expect(() => loadConfig(prod)).toThrow(/ALLOWED_ORIGINS is required in production/);
    expect(() => loadConfig({ ...prod, ALLOWED_ORIGINS: " , " })).toThrow(
      /ALLOWED_ORIGINS is required/,
    );
    expect(() =>
      loadConfig({ ...prod, ALLOWED_ORIGINS: "https://gofast.example,http://gofast.example" }),
    ).toThrow(/ALLOWED_ORIGINS: http:\/\/gofast.example is not https/);
    // CONTROL: https origins pass this check (the next refusal is the fake SMS sender)
    expect(() =>
      loadConfig({ ...prod, ALLOWED_ORIGINS: "https://gofast.example,https://bo.gofast.example" }),
    ).toThrow(/SMS_PROVIDER/);
    expect(loadConfig({}).allowedOrigins).toEqual([]);
    expect(loadConfig({ ALLOWED_ORIGINS: "http://localhost:3000" }).allowedOrigins).toEqual([
      "http://localhost:3000",
    ]);
  });
});

describe("GH-27: the contact form's settings", () => {
  const prod = {
    NODE_ENV: "production",
    ALLOWED_ORIGINS: "https://gofast.example",
    TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
  } as const;
  const contact = {
    ALTCHA_HMAC_KEY: "a".repeat(40),
    S3_ENDPOINT: "http://s3:8333",
    S3_BUCKET: "gofast-files",
    S3_ACCESS_KEY: "ak",
    S3_SECRET_KEY: "real-secret",
  };

  it("RV-27: production refuses the example ALTCHA_HMAC_KEY and the example S3_SECRET_KEY; development accepts them", () => {
    expect(() =>
      loadConfig({ ...prod, ...contact, ALTCHA_HMAC_KEY: EXAMPLE_ALTCHA_HMAC_KEY }),
    ).toThrow(/ALTCHA_HMAC_KEY.*example/);
    expect(() => loadConfig({ ...prod, ...contact, S3_SECRET_KEY: EXAMPLE_S3_SECRET_KEY })).toThrow(
      /S3_SECRET_KEY.*example/,
    );
    // CONTROL: real values pass these checks (the next refusal is the fake SMS sender, which is not about them).
    expect(() => loadConfig({ ...prod, ...contact })).toThrow(/SMS_PROVIDER/);
    expect(
      loadConfig({ ALTCHA_HMAC_KEY: EXAMPLE_ALTCHA_HMAC_KEY, S3_SECRET_KEY: EXAMPLE_S3_SECRET_KEY })
        .altchaHmacKey,
    ).toBe(EXAMPLE_ALTCHA_HMAC_KEY);
  });

  it("an ALTCHA_HMAC_KEY under 32 characters and an S3_ENDPOINT that is not a URL are refused", () => {
    expect(() => loadConfig({ ALTCHA_HMAC_KEY: "short" })).toThrow(/ALTCHA_HMAC_KEY/);
    expect(() => loadConfig({ S3_ENDPOINT: "not a url" })).toThrow(/S3_ENDPOINT/);
  });

  it("the api cannot start without the captcha key and the file store; the region defaults to us-east-1", () => {
    expect(() => requireContact(loadConfig({}))).toThrow(
      /Missing environment: ALTCHA_HMAC_KEY, S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY/,
    );
    expect(requireContact(loadConfig(contact))).toEqual({
      altchaHmacKey: "a".repeat(40),
      s3: {
        endpoint: "http://s3:8333",
        bucket: "gofast-files",
        accessKey: "ak",
        secretKey: "real-secret",
        region: "us-east-1",
      },
    });
  });
});

describe("GH-230 LIV-10: the virus scan's settings (clamd)", () => {
  it("reads CLAMAV_HOST and CLAMAV_PORT, with the clamd port 3310 when unset", () => {
    expect(loadConfig({ CLAMAV_HOST: "clamav" }).clamav).toEqual({ host: "clamav", port: 3310 });
    expect(loadConfig({ CLAMAV_HOST: "clamav", CLAMAV_PORT: "3311" }).clamav.port).toBe(3311);
  });
  it("refuses a CLAMAV_PORT that is not a port", () => {
    for (const bad of ["0", "70000", "abc", "33.5"])
      expect(() => loadConfig({ CLAMAV_PORT: bad }), bad).toThrow(/CLAMAV_PORT/);
  });
  it("the api cannot start without CLAMAV_HOST (no scan, no photo: fail closed)", () => {
    expect(() => requireScanner(loadConfig({}))).toThrow(/Missing environment: CLAMAV_HOST/);
    expect(requireScanner(loadConfig({ CLAMAV_HOST: "clamav" }))).toEqual({
      host: "clamav",
      port: 3310,
    });
  });
});

describe("ADM5 PUBLIC_BACKOFFICE_URL (the link of the staff invitation)", () => {
  it("is an origin or the process does not start", () => {
    expect(() => loadConfig({ PUBLIC_BACKOFFICE_URL: "http://127.0.0.1:3001/fr" })).toThrow(
      /PUBLIC_BACKOFFICE_URL.*origin/,
    );
    expect(
      loadConfig({ PUBLIC_BACKOFFICE_URL: "https://bo.gofast.example" }).publicBackofficeUrl,
    ).toBe("https://bo.gofast.example");
  });

  it("RV-27: the worker requires it in production only", () => {
    const at = (nodeEnv: "production" | "development", publicBackofficeUrl?: string) =>
      requireBackofficeUrl({ ...loadConfig({}), nodeEnv, publicBackofficeUrl });
    expect(() => at("production")).toThrow(/PUBLIC_BACKOFFICE_URL/);
    expect(at("development")).toBeUndefined();
    expect(at("production", "https://bo.gofast.example")).toBe("https://bo.gofast.example");
    expect(() => at("production", "http://127.0.0.1:3001")).toThrow(/https/);
  });

  it("an empty value, as compose passes an unset variable, is unset", () => {
    expect(loadConfig({ PUBLIC_BACKOFFICE_URL: "" }).publicBackofficeUrl).toBeUndefined();
  });
});

describe("CLX4: the e-mail settings", () => {
  const brevo = {
    EMAIL_PROVIDER: "brevo",
    BREVO_API_KEY: "xkeysib-fake-key",
    EMAIL_FROM_ADDRESS: "envoi@example.tn",
  };

  it("defaults: the fake sender, the product's name, 300 a day; an empty string is unset", () => {
    for (const env of [{}, { EMAIL_PROVIDER: "", BREVO_API_KEY: "", EMAIL_DAILY_LIMIT: "" }]) {
      const config = loadConfig(env);
      expect(config.emailProvider).toBe("fake");
      expect(config.email).toEqual({ fromName: "Apex Delivery", dailyLimit: 300 });
      expect(requireEmail(config)).toBeUndefined();
    }
  });

  it("requireEmail gives the worker the complete set", () => {
    const env = { ...brevo, EMAIL_FROM_NAME: "Apex Delivery Test", EMAIL_DAILY_LIMIT: "50" };
    expect(requireEmail(loadConfig(env))).toEqual({
      provider: "brevo",
      apiKey: "xkeysib-fake-key",
      from: { email: "envoi@example.tn", name: "Apex Delivery Test" },
      dailyLimit: 50,
    });
  });

  it("the api loads with brevo and no key; the worker does not, and is told what is missing", () => {
    const config = loadConfig({ EMAIL_PROVIDER: "brevo" });
    expect(() => requireEmail(config)).toThrow(
      "Missing environment: BREVO_API_KEY, EMAIL_FROM_ADDRESS",
    );
  });

  const resend = {
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_fake_key",
    EMAIL_FROM_ADDRESS: "envoi@example.tn",
  };

  it("resend takes its own key and 100 a day, unless the limit is set", () => {
    const env = { ...resend, BREVO_API_KEY: "xkeysib-fake-key", EMAIL_DAILY_LIMIT: "" };
    expect(requireEmail(loadConfig(env))).toEqual({
      provider: "resend",
      apiKey: "re_fake_key",
      from: { email: "envoi@example.tn", name: "Apex Delivery" },
      dailyLimit: 100,
    });
    expect(loadConfig({ ...resend, EMAIL_DAILY_LIMIT: "2000" }).email.dailyLimit).toBe(2000);
  });

  it("the api loads with resend and no key; the worker is told the chosen provider's key", () => {
    const config = loadConfig({ EMAIL_PROVIDER: "resend", BREVO_API_KEY: "xkeysib-fake-key" });
    expect(config.email.dailyLimit).toBe(100);
    expect(() => requireEmail(config)).toThrow(
      "Missing environment: RESEND_API_KEY, EMAIL_FROM_ADDRESS",
    );
  });

  it.each([
    ["RESEND_API_KEY", "re_secret key"],
    ["RESEND_API_KEY", "re_secret\n"],
    ["BREVO_API_KEY", "xkeysib secret"],
    ["BREVO_API_KEY", "xkeysib-secret\n"],
    ["BREVO_API_KEY", "xkeysib-secret\u0007"],
    ["EMAIL_FROM_ADDRESS", "secret"],
    ["EMAIL_FROM_NAME", "secret\r\nBcc: x"],
    ["EMAIL_FROM_NAME", "s".repeat(71)],
    ["EMAIL_DAILY_LIMIT", "0"],
  ])("%s is refused by name, never with its value", (name, value) => {
    let message = "";
    try {
      loadConfig({ ...brevo, [name]: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(name);
    expect(message).not.toContain("secret");
  });
});

describe("T60 STAFF_ACCESS (the back office behind the VPN)", () => {
  it("T60 is `any` unless set, and takes `backoffice`", () => {
    expect(loadConfig({}).staffAccess).toBe("any");
    expect(loadConfig({ STAFF_ACCESS: "backoffice" }).staffAccess).toBe("backoffice");
  });

  it.each(["", "vpn", "Backoffice", "all"])(
    "T60 %j stops the start: a typo must not leave the door open",
    (value) => {
      expect(() => loadConfig({ STAFF_ACCESS: value })).toThrow(/STAFF_ACCESS/);
    },
  );
});

describe("R904: the SMS settings", () => {
  const textbee = {
    SMS_PROVIDER: "textbee",
    TEXTBEE_API_KEY: "tb-fake-key",
    SMS_ALLOWED_PHONES: " 20 000 000 , +216 50-000-001,0021690000002, ",
  };

  it("R904: SMS_PROVIDER is fake by default, and empty values are unset", () => {
    for (const env of [{}, { SMS_PROVIDER: "", TEXTBEE_API_KEY: "", SMS_ALLOWED_PHONES: "" }]) {
      const config = loadConfig(env);
      expect(config.smsProvider).toBe("fake");
      expect(config.sms).toEqual({ apiKey: undefined, allowedPhones: [] });
      expect(requireSms(config)).toBeUndefined();
    }
    expect(() => loadConfig({ SMS_PROVIDER: "twilio" })).toThrow(/SMS_PROVIDER/);
  });

  it("R904: requireSms gives the worker the key and the normalised phones", () => {
    expect(requireSms(loadConfig(textbee))).toEqual({
      apiKey: "tb-fake-key",
      allowedPhones: new Set(["+21620000000", "+21650000001", "+21690000002"]),
    });
  });

  it("R904: the api and ws load without them; the worker names what is missing", () => {
    const config = loadConfig({ SMS_PROVIDER: "textbee", SMS_ALLOWED_PHONES: " , " });
    expect(() => requireSms(config)).toThrow(
      "Missing environment: TEXTBEE_API_KEY, SMS_ALLOWED_PHONES",
    );
    expect(() => requireSms(loadConfig({ ...textbee, SMS_ALLOWED_PHONES: "" }))).toThrow(
      /^Missing environment: SMS_ALLOWED_PHONES$/,
    );
  });

  it("R904: an invalid phone stops the start by the variable's name, never with the number", () => {
    for (const bad of ["123", "+33600000000", "20000000;50000000"]) {
      expect(() => loadConfig({ SMS_ALLOWED_PHONES: `20000000,${bad}` })).toThrow(
        /^Invalid environment: SMS_ALLOWED_PHONES: an entry is not a Tunisian phone number$/,
      );
    }
  });

  it("R904: a key with a space or a line break is refused, not shown", () => {
    let message = "";
    try {
      loadConfig({ ...textbee, TEXTBEE_API_KEY: "tb-secret\n" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/TEXTBEE_API_KEY/);
    expect(message).not.toContain("tb-secret");
  });

  it("R904: production refuses textbee, with its own reason", () => {
    expect(() =>
      loadConfig({
        ...textbee,
        NODE_ENV: "production",
        TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
        ALLOWED_ORIGINS: "https://gofast.example",
      }),
    ).toThrow(/SMS_PROVIDER=textbee is for tests only/);
  });
});

describe("GH-736: production and a missing or example setting", () => {
  // every refusal above this one passes; the next one is the fake SMS sender
  const prod = {
    NODE_ENV: "production",
    ALLOWED_ORIGINS: "https://gofast.example",
    TOTP_KEY: Buffer.alloc(32, 5).toString("base64"),
  } as const;

  it("T60: unset STAFF_ACCESS is backoffice in production and any elsewhere", () => {
    // no production start succeeds today (no SMS provider), so the value is read from the refusals: unset passes to the next one
    expect(() => loadConfig(prod)).toThrow(/SMS_PROVIDER/);
    expect(staffDoor(undefined, "production")).toBe("backoffice");
    expect(staffDoor("backoffice", "production")).toBe("backoffice");
    expect(staffDoor(undefined, "development")).toBe("any");
    expect(staffDoor(undefined, "test")).toBe("any");
    expect(staffDoor("any", "development")).toBe("any");
    expect(loadConfig({ NODE_ENV: "test" }).staffAccess).toBe("any");
  });

  it("T60: production refuses STAFF_ACCESS=any", () => {
    expect(() => loadConfig({ ...prod, STAFF_ACCESS: "any" })).toThrow(
      "Invalid environment: STAFF_ACCESS=any lets staff in from the public sites and is refused in production",
    );
    expect(() => loadConfig({ ...prod, STAFF_ACCESS: "backoffice" })).toThrow(/SMS_PROVIDER/);
  });

  it.each(EXAMPLE_AUTH_SECRETS)("production refuses the example AUTH_SECRET %s", (secret) => {
    expect(() => loadConfig({ ...prod, AUTH_SECRET: secret })).toThrow(/AUTH_SECRET.*example/);
    // CONTROL: another secret passes, and development takes the example
    expect(() => loadConfig({ ...prod, AUTH_SECRET: "s".repeat(40) })).toThrow(/SMS_PROVIDER/);
    expect(loadConfig({ AUTH_SECRET: secret }).authSecret).toBe(secret);
  });
});

describe("PRO-08 the settings of the Shopify app", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const all = {
    SHOPIFY_CLIENT_ID: "client-fake",
    SHOPIFY_CLIENT_SECRET: "secret-fake",
    SHOPIFY_KEY_ID: "kid-fake",
    SHOPIFY_PRIVATE_KEY: Buffer.from(pem).toString("base64"),
  };

  it("PRO-08 takes all four, and none is off (empty as unset)", () => {
    expect(loadConfig(all).shopify).toMatchObject({ clientId: "client-fake", privateKey: pem });
    expect(loadConfig({}).shopify).toBeUndefined();
    expect(loadConfig({ SHOPIFY_CLIENT_ID: "" }).shopify).toBeUndefined();
  });

  it.each(Object.keys(all))("PRO-08 refuses a set without %s", (name) => {
    expect(() => loadConfig({ ...all, [name]: "" })).toThrow(/go together/);
  });

  it("PRO-08 refuses a key that is no RSA private key, without saying it", () => {
    const bad = Buffer.from("not-a-key").toString("base64");
    expect(() => loadConfig({ ...all, SHOPIFY_PRIVATE_KEY: bad })).toThrow(/RSA private key/);
    expect(() => loadConfig({ ...all, SHOPIFY_PRIVATE_KEY: bad })).not.toThrow(new RegExp(bad));
  });
});
