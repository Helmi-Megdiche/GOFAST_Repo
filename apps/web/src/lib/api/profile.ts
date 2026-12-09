import type { Locale } from "@fastgo/i18n";
import type { components } from "@fastgo/contract";
import { expireSession, getSession, hasSessionCopy, signOut } from "../data/session";
import type { CloseOutcome, PortProfile, ProfilePort, ProfileWrite } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, asErrorBody, traceIdOf } from "./errors";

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

export function createApiProfile(client: Client): ProfilePort {
  return {
    kind: "api",
    // No API route yet, or no web adapter yet: hidden, with a notice (the `account` switch plan).
    emailAvailable: false,
    googleAvailable: false,
    closeAvailable: true,
    addressBookAvailable: true,
    invoicesAvailable: false,
    claimsAvailable: false,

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

    setNotifications: (_session, prefs) =>
      write(client, {
        notifications: { sms: prefs.sms, email: prefs.email, offers: prefs.offers },
      }),

    // R902 / RV-17: the body is {locale} alone, so the name and the toggles are never rewritten.
    setLocale: (_session, locale) => write(client, { locale }),

    // No route says whether an order is open or an amount is due: DELETE /v1/me decides (409 activeOrder).
    closeBlocker: () => null,

    /**
     * R105, DELETE /v1/me. `x-replay: state`: no Idempotency-Key, and a second call answers 401, so this
     * is called once per confirmation and never retried. Only a 204 clears this device (the session as
     * a sign-out does, and the order draft, locked or not: it holds the person's names and phones).
     */
    async closeAccount(): Promise<CloseOutcome> {
      const { error, response } = await client.DELETE("/v1/me");
      if (response.status === 204) {
        // signOut, not clearSessionCopy: no "storage" event in this tab, so the page guard does not
        // send the person to sign-in before the dialog takes them home (the same end as the mock).
        signOut();
        return { status: "closed" };
      }
      if (response.status === 409) {
        const fields = asErrorBody(error)?.error.fields ?? [];
        if (fields.some((f) => f.name === "orders" && f.reason === "activeOrder")) {
          return { status: "refused", reason: "activeOrder" };
        }
      }
      if (response.status === 403) return { status: "forbidden" };
      if (response.status === 401) {
        // Never "closed": the cookie is gone, which a second call after a close also looks like. The
        // client already dropped the copy when auth is on the api; this covers the other flags.
        if (hasSessionCopy()) expireSession();
        return { status: "signedOut" };
      }
      return fail(response.status, error);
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
