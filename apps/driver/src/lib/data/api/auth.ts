import type { components } from "@fastgo/contract";
import { now as clockNow } from "../../clock";
import { signInTransport } from "../../platform";
import { getDeviceId } from "../device-id";
import type { DeviceStatus, DriverAuthPort, DriverSession, SignInResult } from "../ports";
import { createApiClient, type ApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

type DriverMe = components["schemas"]["DriverMe"];

export type ApiAuthOptions = Omit<ApiClientOptions, "onUnauthorized"> & {
  /** Tests pass a clock; default the app clock. */
  now?: () => number;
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

/**
 * The API adapter of the driver sign-in (LIV-01), cookie transport only. The session is the httpOnly cookie; this adapter keeps the
 * server's answer in memory (never in storage, RV-19) and never holds a PIN or a token. Any 401 from a driver route clears it; a
 * lost answer or a 5xx never does (RV-31).
 */
export function createApiAuth(options: ApiAuthOptions = {}): DriverAuthPort {
  const now = options.now ?? clockNow;
  const transport = options.transport ?? signInTransport;
  const deviceId = options.deviceId ?? getDeviceId;
  let session: DriverSession | null = null;

  const client: ApiClient = createApiClient({
    ...options,
    onUnauthorized: () => {
      session = null;
    },
  });

  const toSession = (me: DriverMe): DriverSession => ({
    driverId: me.driver_id,
    firstName: me.first_name,
    deviceId: deviceId(),
  });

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
      if (response.status === 404) return { known: false };
      if (response.status === 429) {
        const wait = retryAfterMs(response);
        if (wait !== null) {
          return { known: true, driver: { firstName: "" }, lockedUntil: now() + wait };
        }
      }
      throw new Error(`device lookup answered ${response.status}`);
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
          session = toSession(data);
          return { ok: true, session };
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
            : { ok: false, reason: "locked", lockedUntil: now() + wait };
        }
        if (response.status === 404) return { ok: false, reason: "unknownDevice" };
        if (response.status === 400) return { ok: false, reason: "badFormat" };
        return unavailable;
      } catch (error) {
        if (error instanceof NetworkError) return unavailable;
        throw error;
      }
    },

    currentSession: () => session,

    async restore(): Promise<DriverSession | null> {
      try {
        const { data, response } = await client.GET("/v1/driver/session");
        if (response.status === 200 && isMe(data)) session = toSession(data);
        else if (response.status === 401) session = null;
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
      }
      return session;
    },

    async signOut(): Promise<void> {
      try {
        await client.DELETE("/v1/sessions");
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
      } finally {
        // The device id stays. If the call was lost, the cookie may still be valid: the next start asks the server again.
        session = null;
      }
    },
  };
}
