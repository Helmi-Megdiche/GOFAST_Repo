import { maskPhone, normalizePhone } from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type {
  AcceptInvitationResult,
  AuthPort,
  AuthPurpose,
  AuthSendResult,
  AuthVerifyResult,
  GoogleSessionInput,
  GoogleSessionResult,
  OpenInvitationsResult,
  ResetResult,
  SignInResult,
  SignUpResult,
} from "../data/ports";
import {
  adoptSession,
  clearSessionCopy,
  getSession,
  sessionEpoch,
  signOut,
  type Session,
} from "../data/session";
import type { createApiClient } from "./client";
import { NetworkError, fieldNamesOf } from "./errors";
import { codeRefusal, firstField, waitAfter } from "./code-answers";

type Me = components["schemas"]["Me"];
type Client = ReturnType<typeof createApiClient>;

/** Me to the display copy. A staff account is not a customer or merchant session: null. */
export function toSession(me: Me): Session | null {
  if (me.kind !== "customer" && me.kind !== "merchant") return null;
  return {
    accountId: me.account_id,
    userId: me.user_id,
    role: me.kind === "merchant" && (me.role === "admin" || me.role === "user") ? me.role : null,
    kind: me.kind,
    contract: me.contract === "validated" || me.contract === "pending" ? me.contract : null,
    phoneVerified: me.phone_verified,
    maskedPhone: me.phone ? maskPhone(me.phone) : "",
  };
}

/**
 * The api adapter of the auth domain. The cookie is the authority; the localStorage copy is only
 * for display and is kept in step from Me. Instance state: the proofs of resets that ended
 * "unavailable" (Change A), so use one instance per page load (see authPort).
 */
export function createApiAuth(
  client: Client,
  options: { now?: () => number; googleClientId?: string } = {},
): AuthPort {
  const now = options.now ?? Date.now;
  // An empty or blank id is no id: no button (ESP-09).
  const googleClientId = options.googleClientId?.trim() || null;
  const unavailable = { status: "unavailable" } as const;
  const maybeDone = new Set<string>();

  const wait = (response: Response) => waitAfter(response, now);

  /** A cut or a timeout is "unavailable", never a result. */
  const guard = async <T>(run: () => Promise<T>): Promise<T | typeof unavailable> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof NetworkError) return unavailable;
      throw error;
    }
  };

  const refreshSession = async (): Promise<Session | null> => {
    const asked = sessionEpoch();
    try {
      const { data, response } = await client.GET("/v1/me");
      // Older than an expiry (the client lets it through, the person has not left): it must not bring
      // the session back, nor unlock the draft.
      if (response.status === 200 && sessionEpoch() !== asked) return getSession();
      if (response.status === 200 && data) {
        const session = toSession(data);
        if (!session) {
          clearSessionCopy();
          return null;
        }
        adoptSession(session, "read");
        return session;
      }
      if (response.status === 401) return null; // the client already dropped the copy
      return getSession();
    } catch (error) {
      if (error instanceof NetworkError) return getSession();
      throw error;
    }
  };

  /** GET /v1/me, no fallback to the copy. A session only when the cookie belongs to this phone. */
  const confirmCreated = async (
    phone: string,
  ): Promise<{ status: "created"; session: Session } | null> => {
    try {
      const { data, response } = await client.GET("/v1/me");
      if (response.status !== 200 || !data || data.phone !== phone) return null;
      const session = toSession(data);
      if (!session) return null;
      adoptSession(session);
      return { status: "created", session };
    } catch (error) {
      if (error instanceof NetworkError) return null;
      throw error;
    }
  };

  return {
    kind: "api",
    googleAvailable: googleClientId !== null,
    googleClientId,
    rememberMe: false,

    signIn: (identifier, password): Promise<SignInResult> =>
      guard(async () => {
        const { data, response } = await client.POST("/v1/sessions", {
          body: { identifier, password },
        });
        if (response.status === 201 && data) {
          const session = toSession(data);
          if (!session) {
            // A staff cookie must not stay in this browser.
            await client.DELETE("/v1/sessions").catch(() => undefined);
            clearSessionCopy();
            return { status: "invalidCredentials" } as const;
          }
          adoptSession(session);
          return { status: "ok", session, locale: data.locale as Locale } as const;
        }
        if (response.status === 401) return { status: "invalidCredentials" } as const;
        if (response.status === 429) return wait(response);
        return unavailable;
      }),

    sendCode: (phone, purpose: AuthPurpose): Promise<AuthSendResult> =>
      guard(async () => {
        const normalized = normalizePhone(phone);
        if (!normalized) return { status: "invalidTarget" } as const;
        const { data, response } = await client.POST("/v1/phone-checks", {
          body: { phone: normalized, purpose },
        });
        if (response.status === 202 && data) {
          return { status: "sent", expiresAt: data.expires_at, resendAt: data.resend_at } as const;
        }
        if (response.status === 400) return { status: "invalidTarget" } as const;
        if (response.status === 429) return wait(response);
        return unavailable;
      }),

    verifyCode: (phone, purpose, code): Promise<AuthVerifyResult> =>
      guard(async () => {
        const normalized = normalizePhone(phone);
        if (!normalized) return { status: "noCode" } as const;
        const { data, error, response } = await client.POST("/v1/phone-checks/verify", {
          body: { phone: normalized, purpose, code },
        });
        if (response.status === 200 && data) {
          return { status: "ok", checkId: data.phone_check_id } as const;
        }
        return codeRefusal(response, error, now) ?? unavailable;
      }),

    signUp: async (input, checkId): Promise<SignUpResult> => {
      const phone = normalizePhone(input.phone);
      if (!checkId || !phone) return { status: "notVerified" };
      try {
        const { data, error, response } = await client.POST("/v1/accounts", {
          body: {
            kind: input.kind,
            name: input.name,
            phone,
            phone_check_id: checkId,
            // Always null: the e-mail is confirmed later, so "taken" never tells who has an account.
            email: null,
            password: input.password,
            locale: input.locale,
            terms_accepted: true,
            ...(input.taxNumber ? { tax_number: input.taxNumber } : {}),
            ...(input.billingAddress ? { billing_address: input.billingAddress } : {}),
          },
        });
        if (response.status === 201 && data) {
          const session = toSession(data);
          if (!session) return unavailable;
          adoptSession(session);
          return { status: "created", session };
        }
        if (response.status === 429) return wait(response);
        if (
          response.status === 400 &&
          fieldNamesOf(error).some((name) => name === "tax_number" || name === "billing_address")
        ) {
          return { status: "companyRefused" };
        }
        // 400 and 403: the proof or the form is refused. Back to the form, so a retry cannot loop.
        if (response.status === 400 || response.status === 403) return { status: "notVerified" };
        if (response.status === 422) {
          const field = firstField(error);
          if (field?.reason === "phoneTaken") return { status: "phoneTaken" };
          if (field?.reason === "passwordTooShort") return { status: "tooShort" };
          if (field?.reason === "passwordTooEasy") return { status: "tooEasy" };
          return { status: "notVerified" };
        }
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        // Change A: the answer may have been lost after the account was created. Only the server
        // decides: the local copy is not evidence. Created needs a 200 for this very phone.
        return (await confirmCreated(phone)) ?? unavailable;
      }
    },

    resetPassword: async (phone, checkId, password): Promise<ResetResult> => {
      const normalized = normalizePhone(phone);
      if (!checkId || !normalized) return { status: "notVerified" };
      try {
        const { error, response } = await client.POST("/v1/password-resets", {
          body: { phone: normalized, phone_check_id: checkId, new_password: password },
        });
        if (response.status === 204) return { status: "ok" };
        if (response.status === 429) return wait(response);
        if (response.status === 422) {
          const reason = firstField(error)?.reason;
          if (reason === "passwordTooShort") return { status: "tooShort" };
          if (reason === "passwordTooEasy") return { status: "tooEasy" };
          // The proof is used once: after an unavailable, this refusal may mean the first call worked.
          return maybeDone.has(checkId) ? { status: "maybeChanged" } : { status: "notVerified" };
        }
        maybeDone.add(checkId);
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        maybeDone.add(checkId);
        return unavailable;
      }
    },

    openTeamInvitations: (rawPhone, checkId): Promise<OpenInvitationsResult> =>
      guard(async () => {
        const phone = normalizePhone(rawPhone);
        if (!checkId || !phone) return { status: "notVerified" } as const;
        const { data, error, response } = await client.POST("/v1/team-invitations/open", {
          body: { phone, phone_check_id: checkId },
        });
        if (response.status === 200 && data) {
          return {
            status: "ok",
            invitations: data.map((invitation) => ({
              id: invitation.id,
              companyName: invitation.company_name,
              role: invitation.role,
              expiresAt: invitation.expires_at,
            })),
          } as const;
        }
        if (response.status === 429) return wait(response);
        if (response.status === 422) {
          return firstField(error)?.reason === "phoneTaken"
            ? ({ status: "phoneTaken" } as const)
            : ({ status: "notVerified" } as const);
        }
        return unavailable;
      }),

    acceptTeamInvitation: async (input, checkId): Promise<AcceptInvitationResult> => {
      const phone = normalizePhone(input.phone);
      if (!checkId || !phone) return { status: "notVerified" };
      try {
        const { data, error, response } = await client.POST("/v1/team-invitations/accept", {
          body: {
            invitation_id: input.invitationId,
            phone,
            phone_check_id: checkId,
            password: input.password,
            locale: input.locale,
            terms_accepted: true,
          },
        });
        if (response.status === 201 && data) {
          const session = toSession(data);
          if (!session) return unavailable;
          adoptSession(session);
          return { status: "created", session };
        }
        if (response.status === 404) return { status: "gone" };
        if (response.status === 429) return wait(response);
        if (response.status === 422) {
          const reason = firstField(error)?.reason;
          if (reason === "phoneTaken") return { status: "phoneTaken" };
          if (reason === "passwordTooShort") return { status: "tooShort" };
          if (reason === "passwordTooEasy") return { status: "tooEasy" };
          return { status: "notVerified" };
        }
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        // As sign-up: the answer may be lost after the account was made. Only the server says so.
        return (await confirmCreated(phone)) ?? unavailable;
      }
    },

    googleSession: (input: GoogleSessionInput): Promise<GoogleSessionResult> =>
      guard(async () => {
        const phone = input.phone === undefined ? undefined : normalizePhone(input.phone);
        // Never send a raw phone: a field error, nothing goes out.
        if (phone === null) return { status: "phoneInvalid" } as const;
        const { data, error, response } = await client.POST("/v1/sessions/google", {
          body: {
            credential: input.credential,
            ...(phone !== undefined ? { phone } : {}),
            ...(input.phoneCheckId !== undefined ? { phone_check_id: input.phoneCheckId } : {}),
            ...(input.termsAccepted !== undefined ? { terms_accepted: input.termsAccepted } : {}),
            ...(input.linkCode !== undefined ? { link_code: input.linkCode } : {}),
            locale: input.locale,
          },
        });
        if (response.status === 201 && data) {
          const session = toSession(data);
          if (!session) {
            // A staff cookie must not stay in this browser (as sign-in).
            await client.DELETE("/v1/sessions").catch(() => undefined);
            clearSessionCopy();
            return { status: "forbidden" } as const;
          }
          adoptSession(session);
          return { status: "ok", session, locale: data.locale as Locale } as const;
        }
        if (response.status === 403) return { status: "forbidden" } as const;
        if (response.status === 401) return { status: "invalidCredential" } as const;
        if (response.status === 503) return { status: "providerUnavailable" } as const;
        if (response.status === 429) return wait(response);
        if (response.status === 422) {
          const field = firstField(error);
          const key = `${field?.name}/${field?.reason}`;
          switch (key) {
            case "phone_check_id/phoneRequired":
              return { status: "phoneRequired" } as const;
            case "credential/linkCodeRequired":
              return { status: "linkCodeRequired" } as const;
            case "credential/otherGoogleAccount":
              return { status: "otherGoogleAccount" } as const;
            case "terms_accepted/termsRequired":
              return { status: "termsRequired" } as const;
            case "phone/phoneTaken":
              return { status: "phoneTaken" } as const;
            case "phone_check_id/invalid":
              return { status: "phoneCheckInvalid" } as const;
            case "link_code/wrong":
              return {
                status: "linkWrong",
                attemptsLeft: field?.details?.attempts_left ?? 0,
              } as const;
            case "link_code/expired":
              return { status: "linkExpired" } as const;
            case "link_code/noCode":
              return { status: "linkNoCode" } as const;
          }
        }
        return unavailable;
      }),

    refreshSession,

    async signOut() {
      try {
        const { response } = await client.DELETE("/v1/sessions");
        // RV-31: any other answer leaves the cookie possibly valid.
        if (response.status !== 204 && response.status !== 401) return { ok: false };
      } catch {
        // A cut, the time limit, or an answer about a person who has left since (lib/api/client.ts).
        return { ok: false };
      }
      signOut();
      clearSessionCopy();
      return { ok: true };
    },
  };
}
