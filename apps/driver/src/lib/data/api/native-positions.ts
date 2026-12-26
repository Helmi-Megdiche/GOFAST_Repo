import { CapacitorHttp } from "@capacitor/core";
import { readStoredLocale } from "../../locale";
import { serverClock } from "../../server-clock";
import type { DriverAuthPort, PositionPort } from "../ports";
import { positionBody, positionResult } from "./position-answer";

export type NativePositionsOptions = {
  http?: Pick<typeof CapacitorHttp, "request">;
  /** Empty: the page's own origin (the native request needs an absolute URL). Null: no API origin, nothing is sent. */
  baseUrl?: string | null;
  disableRedirects?: boolean;
  locale?: () => string;
  /** Extra headers, read on every send: the session token of the Android app. */
  headers?: () => Record<string, string>;
  onServerTime?: (dateHeader: string) => void;
  onUnauthorized?: () => void;
};

/**
 * Positions of the Android app on the API (LIV-02). The WebView stops requests about 5 minutes after it leaves the screen, and its
 * timers slow down: the request goes through Capacitor's native HTTP, with native timeouts and no timer here.
 */
export function createNativePositions(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: NativePositionsOptions = {},
): PositionPort {
  const {
    http = CapacitorHttp,
    baseUrl = "",
    locale = readStoredLocale,
    headers,
    disableRedirects,
    onServerTime,
    onUnauthorized,
  } = options;
  return {
    async send(driverId, items) {
      if (auth.currentSession()?.driverId !== driverId) return { kind: "ended" };
      if (baseUrl === null) return positionResult(null, null, items);
      const heard = onServerTime ?? serverClock.asking();
      try {
        const response = await http.request({
          url: `${baseUrl || location.origin}/v1/positions`,
          method: "POST",
          headers: {
            ...headers?.(),
            "Content-Type": "application/json",
            "Accept-Language": locale(),
          },
          data: positionBody(items),
          connectTimeout: 10_000,
          readTimeout: 10_000,
          ...(disableRedirects ? { disableRedirects } : {}),
        });
        const date = Object.entries(response.headers).find(
          ([k]) => k.toLowerCase() === "date",
        )?.[1];
        if (date !== undefined) heard(String(date));
        if (response.status === 401) onUnauthorized?.();
        return positionResult(response.status, response.data, items);
      } catch {
        return positionResult(null, null, items);
      }
    },
  };
}
