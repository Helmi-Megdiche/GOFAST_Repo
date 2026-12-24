import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { isValidTrackingCode, normalizeTrackingCode } from "@fastgo/domain";
import type { SessionToken } from "@fastgo/native/session-token";
import { signInUrl } from "@/lib/api/unauthorized";
import { createPushDeviceApi, type PushDeviceApi } from "./push-device-api";

/** APP-04: the phone's notifications. Nothing here logs. */

/** `android/app/src/main/java/tn/gofast/client/PushPlugin.java`. */
export type PushPlugin = {
  state(): Promise<{
    available: boolean;
    permission: "granted" | "denied" | "prompt";
    on: boolean;
  }>;
  /** Rejects with the code `DENIED` when the person refuses. */
  enable(options: { channelName: string }): Promise<{ token: string }>;
  disable(): Promise<void>;
  /** The path of the tapped notification, once. */
  opened(): Promise<{ path?: string }>;
  addListener(event: "opened", listener: () => void): Promise<PluginListenerHandle>;
};

/** `unavailable`: a browser, a build without Firebase, or the server's push is off. */
export type PushView = "unavailable" | "blocked" | "idle" | "on";

export function createAppPush({
  plugin,
  api,
}: {
  plugin: PushPlugin | null;
  api: () => PushDeviceApi;
}) {
  // Moves when a session ends or the person turns it off: an answer from before it is dropped.
  let generation = 0;
  let token: string | null = null;

  const off = async () => {
    await plugin?.disable().catch(() => {});
  };

  async function register(channelName: string): Promise<PushView | "failed"> {
    if (!plugin) return "unavailable";
    const asked = generation;
    const late = () => asked !== generation;
    // The token may arrive after the end of the session: the phone's side is turned off again.
    const dropped = async () => {
      await off();
      return "idle" as const;
    };
    try {
      const got = await plugin.enable({ channelName });
      if (late()) return await dropped();
      token = got.token;
      await api().register(got.token);
      return late() ? await dropped() : "on";
    } catch (error) {
      if (late()) return await dropped();
      if ((error as { code?: string }).code === "DENIED") return "blocked";
      await off();
      return "failed";
    }
  }

  /** At every end of a session: no request, there is no session left to make it with. */
  async function end(): Promise<void> {
    generation += 1;
    token = null;
    await off();
  }

  return {
    end,
    turnOn: register,

    /** Throws when the server cannot say whether its push is on. */
    async read(): Promise<PushView> {
      const phone = await plugin?.state();
      if (!phone?.available || !(await api().available())) return "unavailable";
      if (phone.permission === "denied") return "blocked";
      return phone.on && phone.permission === "granted" ? "on" : "idle";
    },

    async turnOff(): Promise<void> {
      const old = token;
      await end();
      // Best effort: the server also drops a device its next send finds unregistered.
      if (old)
        await api()
          .remove(old)
          .catch(() => {});
    },

    /** At start: a signed-in person who had turned it on sends the token again. */
    async start(signedIn: boolean, channelName: string): Promise<void> {
      if (!plugin) return;
      if (!signedIn) return end();
      const phone = await plugin.state().catch(() => null);
      if (!phone?.available || !phone.on || phone.permission !== "granted") return;
      const asked = generation;
      try {
        const got = await plugin.enable({ channelName });
        if (asked !== generation) return await off();
        token = got.token;
        await api().register(got.token);
        if (asked !== generation) await off();
      } catch {
        // The next start tries again; what the server already holds stays.
      }
    },
  };
}
export type AppPush = ReturnType<typeof createAppPush>;

let shared: AppPush | null = null;
let native: PushPlugin | null = null;

/** The plugin of the installed app; none in a browser or on the mock. */
export function pushPlugin(): PushPlugin | null {
  if (__FG_MOCK__ || !Capacitor.isNativePlatform()) return null;
  return (native ??= registerPlugin<PushPlugin>("Push"));
}

/** The one push of the app. */
export const appPush = (): AppPush =>
  (shared ??= createAppPush({ plugin: pushPlugin(), api: createPushDeviceApi }));

/**
 * Every end of a session passes through the token (sign-out, a 401's wipe, another person signing in): the notifications stop with
 * it, and the next person turns them on again.
 */
export function endingPush(tokens: SessionToken, push: () => AppPush = appPush): SessionToken {
  return {
    ...tokens,
    set: (value) => {
      void push().end();
      return tokens.set(value);
    },
    clear: () => {
      void push().end();
      return tokens.clear();
    },
  };
}

/** Where a tapped notification leads: an order's page, else home. Signed out: the sign-in, then there. */
export function tappedTarget(path: string, locale: string, signedIn: boolean): string {
  const found = /^\/(?:fr|ar|en)\/compte\/commandes\/([^/?#]+)$/.exec(path);
  const code = found?.[1];
  // The validator takes spaces and small letters too: the path must be written as the server writes it.
  if (!code || !isValidTrackingCode(code) || normalizeTrackingCode(code) !== code)
    return `/${locale}`;
  return signedIn ? path : signInUrl(path.slice(1, 3) as "fr" | "ar" | "en", path);
}
