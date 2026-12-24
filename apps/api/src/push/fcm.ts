import { createSign } from "node:crypto";
import type { PushResult } from "./sender.ts";

/** APP-04: the Firebase service account that sends to the Android app. */
export type Fcm = { projectId: string; clientEmail: string; privateKey: string };

export type AppPushIn = {
  /** What the app registered: its Firebase installation ID. A secret, never logged. */
  token: string;
  /** Strings only. No `notification` block: the app's service decides what to show. */
  data: Record<string, string>;
  /** Seconds Google may keep it for a phone that is away. */
  ttl: number;
};

const OAUTH_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const RENEW_BEFORE_MS = 5 * 60_000;

/** A status that is not the sign-in's 2xx: kept to tell the caller. */
class Refused extends Error {
  constructor(readonly status: number) {
    super("refused");
  }
}

/** FCM HTTP v1. No redirect followed, a short timeout, nothing logged or thrown. */
export class FcmSender {
  private access?: { token: Promise<string>; until: number };

  constructor(
    private readonly account: Fcm,
    private readonly transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly timeoutMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  async send({ token, data, ttl }: AppPushIn): Promise<PushResult> {
    try {
      const body = JSON.stringify({
        message: { fid: token, data, android: { priority: "HIGH", ttl: `${ttl}s` } },
      });
      let access = this.accessToken();
      let answer = await this.post(await access, body);
      if (answer.status === 401) {
        await answer.body?.cancel();
        // only the token that was refused: another send may already hold a newer one
        if (this.access?.token === access) this.access = undefined;
        access = this.accessToken();
        answer = await this.post(await access, body);
      }
      const { status } = answer;
      if (status === 404 && (await isUnregistered(answer))) return { outcome: "gone", status };
      await answer.body?.cancel().catch(() => undefined);
      return { outcome: answer.ok ? "sent" : "failed", status };
    } catch (error) {
      return { outcome: "failed", status: error instanceof Refused ? error.status : 0 };
    }
  }

  private post(accessToken: string, body: string): Promise<Response> {
    return this.call(
      `https://fcm.googleapis.com/v1/projects/${this.account.projectId}/messages:send`,
      { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body,
    );
  }

  private call(url: string, headers: Record<string, string>, body: string): Promise<Response> {
    return this.transport(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private accessToken(): Promise<string> {
    if (this.access && this.now() < this.access.until) return this.access.token;
    // until it answers, every send of the pass waits for this one request
    const entry = { token: Promise.resolve(""), until: Number.POSITIVE_INFINITY };
    entry.token = this.signIn().then(
      ({ token, seconds }) => {
        entry.until = this.now() + seconds * 1000 - RENEW_BEFORE_MS;
        return token;
      },
      (error: unknown) => {
        entry.until = 0;
        throw error;
      },
    );
    this.access = entry;
    return entry.token;
  }

  private async signIn(): Promise<{ token: string; seconds: number }> {
    const iat = Math.floor(this.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({
      iss: this.account.clientEmail,
      scope: SCOPE,
      aud: OAUTH_URL,
      iat,
      exp: iat + 3600,
    })}`;
    const signature = createSign("RSA-SHA256")
      .update(unsigned)
      .sign(this.account.privateKey, "base64url");
    const answer = await this.call(
      OAUTH_URL,
      { "content-type": "application/x-www-form-urlencoded" },
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${signature}`,
      }).toString(),
    );
    if (!answer.ok) {
      await answer.body?.cancel();
      throw new Refused(answer.status);
    }
    const got = (await answer.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof got.access_token !== "string" || typeof got.expires_in !== "number")
      throw new Refused(answer.status);
    return { token: got.access_token, seconds: got.expires_in };
  }
}

async function isUnregistered(answer: Response): Promise<boolean> {
  const body = (await answer.json().catch(() => null)) as {
    error?: { details?: { errorCode?: string }[] };
  } | null;
  return body?.error?.details?.some((d) => d.errorCode === "UNREGISTERED") ?? false;
}
