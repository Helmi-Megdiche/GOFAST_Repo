import type { Locale } from "@fastgo/i18n";
import type { components } from "@fastgo/contract";
import { clearSessionCopy, getSession, isIndividual, signOut } from "../data/session";
import type {
  CloseOutcome,
  CloseProof,
  EmailConfirmResult,
  PortProfile,
  ProfilePort,
  ProfileWrite,
} from "../data/ports";
import { forgetPlaced } from "../order/placed-here";
import type { createApiClient } from "./client";
import { codeRefusal, firstField, waitAfter } from "./code-answers";
import {
  AuthRequiredError,
  NetworkError,
  PersonLeftError,
  ServerError,
  asErrorBody,
  traceIdOf,
} from "./errors";

type Client = ReturnType<typeof createApiClient>;
type Me = components["schemas"]["Me"];
type MeChange = components["schemas"]["MeChange"];

const profileOf = (me: Me): PortProfile => ({
  name: me.name,
  phone: me.phone,
  email: me.email,
  google: me.google,
  locale: me.locale as Locale,
  notifications: me.notifications,
  phoneVerified: me.phone_verified,
  emailVerified: me.email_verified,
  passwordSet: me.password_set,
});

/** 401: the session is gone. Every other refusal has no message of its own; only the trace id is kept. */
function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

async function patch(client: Client, body: MeChange) {
  return client.PATCH("/v1/me", { body });
}

/** 200 is ok, 403 (a staff role) is forbidden; 401 and the rest throw. */
async function write(client: Client, body: MeChange): Promise<ProfileWrite> {
  const { error, response } = await patch(client, body);
  if (response.ok) return { status: "ok" };
  if (response.status === 403) return { status: "forbidden" };
  return fail(response.status, error);
}

/**
 * The server says the session is gone (401 on DELETE /v1/me). The person has just confirmed erasing
 * their account, so the order draft is removed outright, not locked for its owner (GH-143): the
 * account may be closed already, and nobody could ever unlock it. Never reported as "closed".
 */
function endedByServer(): CloseOutcome {
  clearSessionCopy();
  forgetPlaced();
  return { status: "signedOut" };
}

/** 422 and 429 on the closing: the proof is wrong, or there were too many tries. Null for any other answer. */
function proofRefusal(
  response: Response,
  error: unknown,
  proof: CloseProof,
  now: () => number,
): CloseOutcome | null {
  if (response.status === 429) return waitAfter(response, now);
  if (response.status !== 422) return null;
  if (firstField(error)?.reason === "required") return { status: "otherProof" };
  if ("password" in proof) {
    return firstField(error)?.reason === "wrong" ? { status: "wrongPassword" } : null;
  }
  const refused = codeRefusal(response, error, now);
  if (refused?.status === "wrong") {
    return { status: "wrongCode", attemptsLeft: refused.attemptsLeft };
  }
  if (refused?.status === "expired") return { status: "codeExpired" };
  return refused?.status === "noCode" ? { status: "noCode" } : null;
}

/**
 * The DELETE was sent but its answer is lost or unreadable (cut, timeout, 5xx): the account may be
 * closed. One GET /v1/me tells: 401 is the same as above; 200 means it still exists, so the original
 * error is thrown and nothing is cleared; a second failure is "unknown", nothing cleared.
 */
async function afterUnknownAnswer(client: Client, original: Error): Promise<CloseOutcome> {
  let status: number | null = null;
  try {
    status = (await client.GET("/v1/me")).response.status;
  } catch {
    // The check failed too (NetworkError): the answer stays unknown.
  }
  if (status === 401) return endedByServer();
  if (status === 200) throw original;
  return { status: "unknown" };
}

/**
 * The PUT was sent but its answer is lost: the code is used once, so ask GET /v1/me whether the
 * address is on the account, verified.
 */
async function emailAfterLostAnswer(client: Client, email: string): Promise<EmailConfirmResult> {
  try {
    const { data } = await client.GET("/v1/me");
    if (data?.email_verified && data.email?.toLowerCase() === email.toLowerCase()) {
      return { status: "ok" };
    }
  } catch {
    // The check failed too: nothing is known.
  }
  return { status: "unavailable" };
}

export function createApiProfile(client: Client, now: () => number = Date.now): ProfilePort {
  return {
    kind: "api",
    // No API route yet, or no web adapter yet: hidden, with a notice (the `account` switch plan).
    emailAvailable: true,
    googleAvailable: false,
    closeAvailable: true,
    addressBookAvailable: true,
    invoicesAvailable: true,
    claimsAvailable: true,

    async get() {
      const { data, error, response } = await client.GET("/v1/me");
      if (!response.ok || !data) fail(response.status, error);
      return profileOf(data);
    },

    async updateName(_session, name) {
      const trimmed = name.trim();
      if (!trimmed) return { status: "invalidName" };
      const { error, response } = await patch(client, { name: trimmed });
      if (response.ok) return { status: "ok" };
      if (response.status === 403) return { status: "forbidden" };
      if (response.status === 400) {
        const fields = asErrorBody(error)?.error.fields ?? [];
        if (fields.some((f) => f.name === "name")) return { status: "invalidName" };
      }
      return fail(response.status, error);
    },

    async sendEmailCode(_session, email) {
      try {
        const { data, response } = await client.POST("/v1/me/email-checks", { body: { email } });
        if (response.status === 202 && data) {
          return { status: "sent", expiresAt: data.expires_at, resendAt: data.resend_at };
        }
        if (response.status === 400) return { status: "invalidTarget" };
        if (response.status === 429) return waitAfter(response, now);
        if (response.status === 401) throw new AuthRequiredError();
        return { status: "unavailable" };
      } catch (e) {
        if (e instanceof NetworkError) return { status: "unavailable" };
        throw e;
      }
    },

    async confirmEmail(_session, email, code) {
      try {
        const { error, response } = await client.PUT("/v1/me/email", { body: { email, code } });
        if (response.ok) return { status: "ok" };
        if (response.status === 401) throw new AuthRequiredError();
        if (response.status === 422 && firstField(error)?.reason === "emailTaken") {
          return { status: "emailTaken" };
        }
        return codeRefusal(response, error, now) ?? { status: "unavailable" };
      } catch (e) {
        if (e instanceof NetworkError) return emailAfterLostAnswer(client, email);
        throw e;
      }
    },

    async setNotifications(_session, changes) {
      const { data, error, response } = await patch(client, { notifications: changes });
      if (response.ok) return { status: "ok", notifications: data?.notifications };
      if (response.status === 403) return { status: "forbidden" };
      return fail(response.status, error);
    },

    // R902 / RV-17: the body is {locale} alone, so the name and the toggles are never rewritten.
    setLocale: (_session, locale) => write(client, { locale }),

    // No route says what blocks the closing: DELETE /v1/me decides (409 activeOrder, amountDue, openClaim or lastAdmin).
    closeBlocker: (session) => (isIndividual(session) ? null : "notAllowed"),

    async sendClosingCode() {
      try {
        const { data, error, response } = await client.POST("/v1/me/closing-codes");
        if (response.status === 202 && data) {
          return { status: "sent", expiresAt: data.expires_at, resendAt: data.resend_at };
        }
        if (response.status === 429) return waitAfter(response, now);
        if (response.status === 401) throw new AuthRequiredError();
        if (response.status === 422 && firstField(error)?.reason === "required") {
          return { status: "otherProof" };
        }
        return { status: "unavailable" };
      } catch (e) {
        if (e instanceof NetworkError) return { status: "unavailable" };
        throw e;
      }
    },

    /**
     * R105 (only an individual customer closes an account here), DELETE /v1/me. `x-replay: state`: no Idempotency-Key, and a second call answers 401, so this
     * is called once per confirmation and never retried. Only a 204 clears this device (the session as
     * a sign-out does, and the order draft, locked or not: it holds the person's names and phones).
     * Only the individual customer asks: any other session gets `forbidden` and no request leaves.
     */
    async closeAccount(session, proof): Promise<CloseOutcome> {
      if (!isIndividual(session)) return { status: "forbidden" };
      let response: Response;
      let error: unknown;
      try {
        const answer = await client.DELETE("/v1/me", {
          body: "password" in proof ? proof : { phone_code: proof.phoneCode },
        });
        response = answer.response;
        error = answer.error;
      } catch (lost) {
        // Nobody to ask for: the next person's session would answer.
        if (lost instanceof PersonLeftError) throw lost;
        // The request may have reached the server and closed the account: ask before saying "failed".
        if (lost instanceof NetworkError) return afterUnknownAnswer(client, lost);
        throw lost;
      }
      const { status } = response;
      if (status === 204) {
        // signOut, not clearSessionCopy: no "storage" event in this tab, so the page guard does not
        // send the person to sign-in before the dialog takes them home (the same end as the mock).
        signOut();
        forgetPlaced();
        return { status: "closed" };
      }
      if (status === 409) {
        const fields = asErrorBody(error)?.error.fields ?? [];
        if (fields.some((f) => f.name === "orders" && f.reason === "activeOrder")) {
          return { status: "refused", reason: "activeOrder" };
        }
        // R605 (GH-182): a return fee is still owed; the API names the field `amount_due`.
        if (fields.some((f) => f.name === "amount_due" && f.reason === "amountDue")) {
          return { status: "refused", reason: "amountDue" };
        }
        // A claim this person opened, or one on an order of theirs, is still open or to complete.
        if (fields.some((f) => f.name === "claims" && f.reason === "openClaim")) {
          return { status: "refused", reason: "openClaim" };
        }
        // MER6: the last admin of a company with other members.
        if (fields.some((f) => f.name === "role" && f.reason === "lastAdmin")) {
          return { status: "refused", reason: "lastAdmin" };
        }
      }
      if (status === 403) return { status: "forbidden" };
      if (status === 401) return endedByServer();
      const refused = proofRefusal(response, error, proof, now);
      if (refused) return refused;
      return afterUnknownAnswer(client, new ServerError(traceIdOf(error)));
    },

    async saveLocaleIfSignedIn(locale) {
      if (!getSession()) return;
      try {
        await write(client, { locale });
      } catch {
        // Silent: the page has already changed language.
      }
    },
  };
}
