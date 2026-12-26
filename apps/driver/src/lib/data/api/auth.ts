import type { components } from "@fastgo/contract";
import { serverClock } from "../../server-clock";
import { phonePlatform, signInTransport } from "../../platform";
import { getDeviceId, isDeviceIdStored } from "../device-id";
import type {
  DeviceStatus,
  DriverAuthPort,
  DriverSession,
  RegisterInput,
  RegisterResult,
  SendCodeResult,
  SignInResult,
  SignOutResult,
} from "../ports";
import { createApiClient, type ApiClient, type ApiClientOptions } from "./client";
import { cookieMark } from "./cookie-mark";
import { NetworkError, asErrorBody } from "./errors";
import type { OfflineCopy } from "./offline-copy";
import { createSessionToken, type SessionToken } from "@fastgo/native/session-token";
import { endTurn, whoAsked } from "./session-turn";
import { createDriverVault } from "./vault";

type DriverMe = components["schemas"]["DriverMe"];

export type ApiAuthOptions = Omit<ApiClientOptions, "onUnauthorized"> & {
  /** The server's time in epoch ms (lock times are server time, never the phone's). Tests pass one; default the shared server clock. */
  serverNow?: () => number;
  /** Default `signInTransport()`. */
  transport?: () => "cookie" | "bearer";
  deviceId?: () => string;
  /** The token of the `bearer` transport, shared with `fetch`. Default: kept in the Android Keystore. */
  tokens?: SessionToken;
  /** #612, ZC2: what opens the app without network (the Android app, or the installed web app). */
  copy?: OfflineCopy;
};

/** Retry-After in seconds, or null when missing or unreadable. */
function retryAfterMs(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  const seconds = Number(raw);
  return seconds > 0 ? seconds * 1000 : null;
}

const isMe = (value: unknown): value is DriverMe =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as DriverMe).driver_id === "string" &&
  typeof (value as DriverMe).first_name === "string";

/** The answer of a refused registration (contract `POST /v1/driver/registrations`). Anything it does not list is `unavailable`. */
function registerRefusal(status: number, error: unknown): RegisterResult {
  const field = asErrorBody(error)?.error.fields[0];
  if (status === 422 && field?.name === "device_id" && field.reason === "deviceTaken") {
    return { ok: false, reason: "deviceTaken" };
  }
  if (status === 422 && field?.name === "code") {
    if (field.reason === "expired" || field.reason === "noCode") {
      return { ok: false, reason: field.reason };
    }
    const left = (field.details as { attempts_left?: unknown } | undefined)?.attempts_left;
    if (field.reason === "wrong" && typeof left === "number") {
      return { ok: false, reason: "wrongCode", attemptsLeft: left };
    }
  }
  if (status === 409 && field?.name === "request" && field.reason === "busy") {
    return { ok: false, reason: "busy" };
  }
  if (status === 400 && field?.name === "pin") return { ok: false, reason: "badPin" };
  if (status === 400 && field?.name === "phone") return { ok: false, reason: "badPhone" };
  return { ok: false, reason: "unavailable" };
}

/**
 * The API adapter of the driver sign-in (LIV-01). The session is the httpOnly cookie (`cookie`), or a token in the Android
 * Keystore (`bearer`, sent by `fetch`). This adapter keeps the server's answer in memory, never in the web storage (RV-19), and never
 * holds a PIN. A 401 from a driver route clears it, unless it answers an older token; a lost answer or a 5xx never does (RV-31).
 * #612, ZC2: `copy` (the Keystore, or IndexedDB in the installed web app) gives the session back to an app reopened without network.
 */
export function createApiAuth(options: ApiAuthOptions = {}): DriverAuthPort {
  const serverNow = options.serverNow ?? (() => serverClock.nowMs());
  const transport = options.transport ?? signInTransport;
  const deviceId = options.deviceId ?? getDeviceId;
  let session: DriverSession | null = null;
  const listeners = new Set<() => void>();
  const setSession = (next: DriverSession | null) => {
    const changed = next?.driverId !== session?.driverId || (next === null) !== (session === null);
    if (changed && session !== null) endTurn();
    session = next;
    if (changed) listeners.forEach((listener) => listener());
  };

  const bearer = transport() === "bearer";
  const tokens = bearer
    ? (options.tokens ?? createSessionToken({ vault: createDriverVault(), deviceId }))
    : null;
  const { copy } = options;
  const usedToken = () => tokens?.current() ?? null;
  /** What the offline copy is bound to. */
  const copyKey = () => (bearer ? usedToken() : cookieMark.current());
  function wipeCopy(): Promise<void> | undefined {
    if (!bearer) cookieMark.remove();
    return copy?.clear();
  }
  /** The token, the session and the offline copy go together. */
  async function forget() {
    setSession(null);
    // Asked together: a sign-in that comes meanwhile starts its own copy after this one is gone.
    await Promise.all([tokens?.clear(), wipeCopy()]);
  }

  const client: ApiClient = createApiClient({
    ...options,
    // With a token, a 401 counts only for the token it answered: each call below compares.
    onUnauthorized: () => {
      if (bearer) return;
      setSession(null);
      void wipeCopy();
    },
  });

  const toSession = (me: DriverMe): DriverSession => ({
    driverId: me.driver_id,
    firstName: me.first_name,
    deviceId: deviceId(),
  });

  /** Asks the server who is signed in. True when it said (200, 401, or another answer under 500), false on a lost answer or a 5xx. */
  async function ask(used: string | null): Promise<boolean> {
    try {
      const { data, response } = await client.GET("/v1/driver/session");
      // Signed in or out while this was in flight: the answer is about an older token.
      if (usedToken() !== used) return true;
      if (response.status === 200 && isMe(data)) {
        void copy?.keepOnly(data.driver_id);
        setSession(toSession(data));
        return true;
      }
      if (response.status === 401) {
        await forget();
        return true;
      }
      // Any other answer under 500 is not an outage.
      return response.status < 500;
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
      return false;
    }
  }

  async function restore(): Promise<DriverSession | null> {
    if (tokens) {
      await tokens.load();
      if (tokens.current() === null) {
        setSession(null);
        await copy?.clear();
        return null;
      }
    }
    // ZC2: no mark, no session of this browser: a copy still there is what a failed wipe left.
    if (!bearer && cookieMark.current() === null) void copy?.clear();
    const used = usedToken();
    if (await ask(used)) return session;
    // #612: the server did not say. An app just opened takes who signed in from the copy of this session.
    const key = copyKey();
    if (copy && key !== null && session === null) {
      const kept = await copy.session(key);
      if (kept && copyKey() === key && session === null) setSession(kept);
    }
    return session;
  }

  /** A new registration is a new PIN: an older token is of no use. */
  async function registered(): Promise<RegisterResult> {
    if (bearer || copy) await forget();
    return { ok: true };
  }

  return {
    async deviceStatus(): Promise<DeviceStatus> {
      // A lost answer or an unexpected status throws: it must not be shown as "unknown device" (RV-28).
      const { data, response } = await client.GET("/v1/driver/devices/{device_id}", {
        params: { path: { device_id: deviceId() } },
      });
      if (response.status === 200 && data) {
        const until = data.locked_until === null ? null : Date.parse(data.locked_until);
        return {
          known: true,
          driver: { firstName: data.first_name },
          lockedUntil: until === null || Number.isNaN(until) ? null : until,
        };
      }
      if (response.status === 404) {
        if (bearer || copy) await forget();
        return { known: false };
      }
      if (response.status === 429) {
        const wait = retryAfterMs(response);
        if (wait !== null) {
          return { known: true, driver: { firstName: "" }, lockedUntil: serverNow() + wait };
        }
      }
      throw new Error(`device lookup answered ${response.status}`);
    },

    async sendRegistrationCode(phone: string): Promise<SendCodeResult> {
      const unavailable = { ok: false, reason: "unavailable" } as const;
      // Checked here too, so no SMS is sent to a phone that could not finish.
      if (!isDeviceIdStored(deviceId())) return { ok: false, reason: "storage" };
      try {
        const { data, response, error } = await client.POST("/v1/driver/registrations/code", {
          body: { phone },
        });
        if (response.status === 202) {
          const resendAt = Date.parse(data?.resend_at ?? "");
          return Number.isNaN(resendAt) ? unavailable : { ok: true, resendAt };
        }
        if (response.status === 429) {
          const wait = retryAfterMs(response);
          return wait === null
            ? unavailable
            : { ok: false, reason: "rateLimited", retryAt: serverNow() + wait };
        }
        if (response.status === 400 && asErrorBody(error)?.error.fields[0]?.name === "phone") {
          return { ok: false, reason: "badPhone" };
        }
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        return unavailable;
      }
    },

    async registerPhone({ phone, code, pin }: RegisterInput): Promise<RegisterResult> {
      const unavailable = { ok: false, reason: "unavailable" } as const;
      const id = deviceId();
      if (!isDeviceIdStored(id)) return { ok: false, reason: "storage" };
      try {
        const { response, error } = await client.POST("/v1/driver/registrations", {
          body: { phone, code, pin, device_id: id, platform: phonePlatform() },
        });
        if (response.status === 201) return registered();
        if (response.status === 429) {
          const wait = retryAfterMs(response);
          return wait === null
            ? unavailable
            : { ok: false, reason: "locked", retryAt: serverNow() + wait };
        }
        return registerRefusal(response.status, error);
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        // The answer was lost: only a 200 of the lookup says this phone is enrolled (contract). A 429 or a lost lookup says nothing.
        try {
          const { response } = await client.GET("/v1/driver/devices/{device_id}", {
            params: { path: { device_id: id } },
          });
          return response.status === 200 ? registered() : unavailable;
        } catch (lookupError) {
          if (!(lookupError instanceof NetworkError)) throw lookupError;
          return unavailable;
        }
      }
    },

    async signIn(pin: string): Promise<SignInResult> {
      const unavailable = { ok: false, reason: "unavailable" } as const;
      await tokens?.load();
      try {
        const { data, response, error } = await client.POST("/v1/driver/sessions", {
          body: { device_id: deviceId(), pin, transport: bearer ? "bearer" : "cookie" },
        });
        if (response.status === 201) {
          if (!isMe(data)) return unavailable;
          if (tokens) {
            const token: unknown = data.session_token;
            if (typeof token !== "string" || token === "") return unavailable;
            const older = tokens.current();
            await Promise.all([tokens.set(token), copy?.start(toSession(data), token)]);
            // Best effort and not awaited. Its own Authorization: the new session is not touched.
            if (older !== null && older !== token) {
              void client
                .DELETE("/v1/sessions", { headers: { Authorization: `Bearer ${older}` } })
                .catch(() => {});
            }
          }
          // #575: every read asked before this sign-in is about an older session, the same driver's too.
          endTurn();
          // Asked before the screens hear of the session, so their first save finds the copy.
          const started = tokens ? undefined : copy?.start(toSession(data), cookieMark.renew());
          setSession(toSession(data));
          await started;
          return { ok: true, session: toSession(data) };
        }
        if (response.status === 401) {
          const field = asErrorBody(error)?.error.fields[0];
          return field?.name === "pin" && field.reason === "invalidCredentials"
            ? { ok: false, reason: "wrong" }
            : unavailable;
        }
        if (response.status === 429) {
          const wait = retryAfterMs(response);
          return wait === null
            ? unavailable
            : { ok: false, reason: "locked", lockedUntil: serverNow() + wait };
        }
        if (response.status === 404) {
          if (bearer || copy) await forget();
          return { ok: false, reason: "unknownDevice" };
        }
        if (response.status === 400) return { ok: false, reason: "badFormat" };
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        // With a token, it was lost with the answer: a restore would answer with an older session.
        if (bearer) return unavailable;
        // The answer was lost, but the server may have created the session and the browser may hold the cookie: ask it (RV-35).
        // #575: it may be a new session, so older reads are void here too.
        endTurn();
        // Only the server's word signs in here: the copy would let in whoever types any PIN without network.
        const said = await ask(usedToken());
        if (session === null) return unavailable;
        if (said) await copy?.start(session, cookieMark.renew());
        return { ok: true, session };
      }
    },

    currentSession: () => session,

    restore,

    async signOut(): Promise<SignOutResult> {
      if (tokens) {
        await tokens.load();
        // No token: this phone holds no session to end.
        if (tokens.current() === null) {
          setSession(null);
          await copy?.clear();
          return { ok: true };
        }
      }
      const used = usedToken();
      const left = whoAsked();
      try {
        const { response } = await client.DELETE("/v1/sessions");
        // Only the server ends a session: 204, or 401 (already over). Anything else leaves the session possibly valid (RV-31).
        if (response.status !== 204 && response.status !== 401) return { ok: false };
        if (usedToken() === used) {
          // #575: also with nothing in memory, so a read still in flight cannot bring the session back.
          endTurn();
          await forget();
        }
        return { ok: true };
      } catch {
        // #575: another request's 401 ended the session first, so the client dropped this answer: it is over all the same.
        return { ok: left() && session === null };
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
