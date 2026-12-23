import { Capacitor } from "@capacitor/core";
import { PhonePermissions, type PhonePermissionsPlugin } from "./native-plugins";

/** AL02 and IP03: the three permissions of a driver's phone. `blocked`: the phone will not ask again. */
export type PermissionName = "location" | "notifications" | "camera";
export type PermissionState = "granted" | "approximate" | "ask" | "blocked" | "missing";
export type PermissionStates = Record<PermissionName, PermissionState>;

export interface PermissionsPort {
  check(): Promise<PermissionStates>;
  /** Asks (when the phone still can) and answers the states of all three. */
  request(name: PermissionName): Promise<PermissionStates>;
  /** The settings page of this app. Android only: a web page cannot open it. */
  openSettings?(): Promise<void>;
}

export function createAndroidPermissions(
  plugin: PhonePermissionsPlugin = PhonePermissions,
): PermissionsPort {
  return {
    check: () => plugin.check(),
    request: (name) => plugin.request({ name }),
    openSettings: () => plugin.openSettings(),
  };
}

type QueryName = "geolocation" | "camera";

/** What the browser adapter needs; a missing function is an API the browser does not have. */
export type WebEnv = {
  query?: (name: QueryName) => Promise<"granted" | "denied" | "prompt">;
  getCurrentPosition?: (ok: () => void, fail: (code: number) => void) => void;
  getUserMedia?: () => Promise<{ getTracks(): { stop(): void }[] }>;
  notification?: {
    readonly permission: NotificationPermission;
    requestPermission(): Promise<NotificationPermission>;
  };
};

function browserEnv(): WebEnv {
  const { permissions, geolocation, mediaDevices } = navigator;
  return {
    query: permissions
      ? // The DOM type may not list "camera": a browser that does not know it throws, which reads as "ask".
        async (name) => (await permissions.query({ name } as PermissionDescriptor)).state
      : undefined,
    getCurrentPosition: geolocation
      ? (ok, fail) =>
          geolocation.getCurrentPosition(
            () => ok(),
            (error) => fail(error.code),
            { timeout: 20_000 },
          )
      : undefined,
    getUserMedia: mediaDevices?.getUserMedia
      ? () => mediaDevices.getUserMedia({ video: true })
      : undefined,
    notification: typeof Notification === "undefined" ? undefined : Notification,
  };
}

export function createWebPermissions(env: WebEnv = browserEnv()): PermissionsPort {
  // Safari may keep answering "prompt" after a grant: what this page load saw is kept in memory. No position is kept.
  const seen: Partial<Record<"location" | "camera", "granted" | "blocked">> = {};

  async function read(name: "location" | "camera"): Promise<PermissionState> {
    let answer: string | undefined;
    try {
      answer = await env.query?.(name === "location" ? "geolocation" : "camera");
    } catch {
      answer = undefined;
    }
    if (answer === "granted") return "granted";
    if (answer === "denied") return "blocked";
    return seen[name] ?? "ask";
  }

  const notifications = (): PermissionState => {
    const permission = env.notification?.permission;
    if (permission === undefined) return "missing";
    return permission === "granted" ? "granted" : permission === "denied" ? "blocked" : "ask";
  };

  async function check(): Promise<PermissionStates> {
    return {
      location: env.getCurrentPosition ? await read("location") : "missing",
      camera: env.getUserMedia ? await read("camera") : "missing",
      notifications: notifications(),
    };
  }

  return {
    check,
    async request(name) {
      if (name === "location" && env.getCurrentPosition) {
        const ask = env.getCurrentPosition;
        await new Promise<void>((done) =>
          ask(
            () => {
              seen.location = "granted";
              done();
            },
            (code) => {
              // PERMISSION_DENIED is 1; a timeout or an unknown position says nothing about the permission.
              if (code === 1) seen.location = "blocked";
              done();
            },
          ),
        );
      } else if (name === "camera" && env.getUserMedia) {
        try {
          const stream = await env.getUserMedia();
          stream.getTracks().forEach((track) => track.stop());
          seen.camera = "granted";
        } catch (error) {
          if ((error as { name?: string }).name === "NotAllowedError") seen.camera = "blocked";
        }
      } else if (name === "notifications") {
        await env.notification?.requestPermission().catch(() => undefined);
      }
      return check();
    },
  };
}

let port: PermissionsPort | null = null;

/** One per page load, so the web adapter keeps what it saw. */
export function permissionsPort(): PermissionsPort {
  port ??=
    Capacitor.getPlatform() === "android" ? createAndroidPermissions() : createWebPermissions();
  return port;
}
