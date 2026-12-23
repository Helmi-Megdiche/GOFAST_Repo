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
import { NetworkError, asErrorBody } from "./errors";

type DriverMe = components["schemas"]["DriverMe"];

export type ApiAuthOptions = Omit<ApiClientOptions, "onUnauthorized"> & {
  /** The server's time in epoch ms (lock times are server time, never the phone's). Tests pass one; default the shared server clock. */
  serverNow?: () => number;
  /** `bearer` is step A1b: it is refused here. Default `signInTransport()`. */
  transport?: () => "cookie" | "bearer";
  deviceId?: () => string;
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
 * The API adapter of the driver sign-in (LIV-01), cookie transport only. The session is the httpOnly cookie; this adapter keeps the
 * server's answer in memory (never in storage, RV-19) and never holds a PIN or a token. Any 401 from a driver route clears it; a
 * lost answer or a 5xx never does (RV-31).
 */
export function createApiAuth(options: ApiAuthOptions = {}): DriverAuthPort {
  const serverNow = options.serverNow ?? (() => serverClock.nowMs());
  const transport = options.transport ?? signInTransport;
  const deviceId = options.deviceId ?? getDeviceId;
  let session: DriverSession | null = null;
  const listeners = new Set<() => void>();
  const setSession = (next: DriverSession | null) => {
    const changed = next?.driverId !== session?.driverId || (next === null) !== (session === null);
    session = next;
    if (changed) listeners.forEach((listener) => listener());
  };

  const client: ApiClient = createApiClient({
    ...options,
    onUnauthorized: () => setSession(null),
  });

  const toSession = (me: DriverMe): DriverSession => ({
    driverId: me.driver_id,
    firstName: me.first_name,
    deviceId: deviceId(),
  });

  async function restore(): Promise<DriverSession | null> {
    if (transport() !== "cookie") return session;
    try {
      const { data, response } = await client.GET("/v1/driver/session");
      if (response.status === 200 && isMe(data)) setSession(toSession(data));
      else if (response.status === 401) setSession(null);
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
    }
    return session;
  }

  return {
    async deviceStatus(): Promise<DeviceStatus> {
      // Bearer on Android is step A1b: nothing is sent (the relative /v1 does not reach the API from the WebView). It is shown as a failed lookup.
      if (transport() !== "cookie") throw new Error("bearer transport is not built (A1b)");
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
      if (response.status === 404) return { known: false };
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
      if (transport() !== "cookie") return unavailable;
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
      if (transport() !== "cookie") return unavailable;
      const id = deviceId();
      if (!isDeviceIdStored(id)) return { ok: false, reason: "storage" };
      try {
        const { response, error } = await client.POST("/v1/driver/registrations", {
          body: { phone, code, pin, device_id: id, platform: phonePlatform() },
        });
        if (response.status === 201) return { ok: true };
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
          return response.status === 200 ? { ok: true } : unavailable;
        } catch (lookupError) {
          if (!(lookupError instanceof NetworkError)) throw lookupError;
          return unavailable;
        }
      }
    },

    async signIn(pin: string): Promise<SignInResult> {
      const unavailable = { ok: false, reason: "unavailable" } as const;
      // Bearer on Android is step A1b (the token needs the Keystore): refused, with nothing sent and nothing logged.
      if (transport() !== "cookie") return unavailable;
      try {
        const { data, response, error } = await client.POST("/v1/driver/sessions", {
          body: { device_id: deviceId(), pin, transport: "cookie" },
        });
        if (response.status === 201) {
          if (!isMe(data)) return unavailable;
          setSession(toSession(data));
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
        if (response.status === 404) return { ok: false, reason: "unknownDevice" };
        if (response.status === 400) return { ok: false, reason: "badFormat" };
        return unavailable;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        // The answer was lost, but the server may have created the session and the browser may hold the cookie: ask it (RV-35).
        const found = await restore();
        return found === null ? unavailable : { ok: true, session: found };
      }
    },

    currentSession: () => session,

    restore,

    async signOut(): Promise<SignOutResult> {
      try {
        const { response } = await client.DELETE("/v1/sessions");
        // Only the server ends a session: 204, or 401 (already over). Anything else leaves the cookie possibly valid (RV-31).
        if (response.status !== 204 && response.status !== 401) return { ok: false };
        setSession(null);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
