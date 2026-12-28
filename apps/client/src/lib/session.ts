import { normalizePhone } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import type { SessionToken } from "@fastgo/native/session-token";
import { toSession } from "@/lib/api/auth";
import { createApiClient } from "@/lib/api/client";
import { firstField, waitAfter } from "@/lib/api/code-answers";
import { NetworkError } from "@/lib/api/errors";
import type { AuthPort } from "@/lib/data/ports";
import {
  adoptSession,
  clearSessionCopy,
  expireSession,
  hasSessionCopy,
  isIndividual,
  signOut,
  type Session,
} from "@/lib/data/session";

export type AppSignInResult =
  | { status: "ok"; session: Session; locale: Locale }
  | { status: "notCustomer" }
  /** The server no longer takes this proof of the phone: only a new code helps. */
  | { status: "proofInvalid" }
  | { status: "wait"; retryAt: string }
  | { status: "unavailable" };

export interface ClientSession {
  /** At start. `onShowable` is called as soon as the screens may be drawn. */
  restore(onShowable?: () => void): Promise<void>;
  signIn(phone: string, checkId: string | undefined, locale: Locale): Promise<AppSignInResult>;
  signOut(): Promise<void>;
}

/** The website's `useSession` listens to "storage"; a write from this window sends none. */
export const announceSession = () => window.dispatchEvent(new Event("storage"));

/**
 * The app's session: the token in memory and in the Android Keystore only, the website's display copy beside it. Call
 * `setApiTransport` with `createAppFetch` first. Nothing here logs.
 */
export function createClientSession(options: {
  tokens: SessionToken;
  auth: Pick<AuthPort, "refreshSession" | "signOut">;
}): ClientSession {
  const { tokens, auth } = options;

  return {
    async restore(onShowable = () => {}) {
      await tokens.load();
      // A copy without a token is signed out.
      if (tokens.current() === null) {
        if (hasSessionCopy()) expireSession();
        return onShowable();
      }
      // With a copy the app opens at once, and the server is asked behind it.
      if (hasSessionCopy()) onShowable();
      await auth.refreshSession();
      announceSession();
      onShowable();
    },

    async signIn(phone, checkId, locale) {
      const unavailable = { status: "unavailable" } as const;
      const normalized = normalizePhone(phone);
      if (!checkId || !normalized) return unavailable;
      await tokens.load();
      const client = createApiClient({ locale, clearSessionOn401: false });
      const end = (token: string) =>
        // Best effort and not awaited, with its own Authorization: the new session is not touched.
        void client
          .DELETE("/v1/sessions", { headers: { Authorization: `Bearer ${token}` } })
          .catch(() => {});
      try {
        const { data, error, response } = await client.POST("/v1/app/sessions", {
          body: { phone: normalized, phone_check_id: checkId, locale, terms_accepted: true },
        });
        if (response.status === 201 && data?.session_token) {
          const session = toSession(data.me);
          if (!session || !isIndividual(session)) {
            end(data.session_token);
            return unavailable;
          }
          const older = tokens.current();
          await tokens.set(data.session_token);
          if (older !== null && older !== data.session_token) end(older);
          adoptSession(session);
          announceSession();
          return { status: "ok", session, locale: data.me.locale as Locale };
        }
        if (response.status === 429) return waitAfter(response, Date.now);
        const field = response.status === 422 ? firstField(error) : null;
        if (field?.reason === "notCustomer") return { status: "notCustomer" };
        if (field?.name === "phone_check_id" && field.reason === "invalid")
          return { status: "proofInvalid" };
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        return unavailable;
      }
    },

    async signOut() {
      await tokens.load();
      // The website's adapter: DELETE /v1/sessions. The phone forgets the person whatever the answer,
      // while the website keeps them signed in when the server did not end the session.
      const { ok } = await auth.signOut();
      if (!ok) {
        signOut();
        clearSessionCopy();
      }
      await tokens.clear();
    },
  };
}
