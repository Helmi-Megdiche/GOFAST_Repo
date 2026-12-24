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
  /** Registers the phone and shows nothing yet. Rejects with the code `DENIED` when the person refuses. */
  enable(options: { channelName: string }): Promise<{ token: string }>;
  /** The server holds this token for the person: show from now on. False when it was turned off or replaced meanwhile. */
  confirm(options: { token: string }): Promise<{ on: boolean }>;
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
  // Moves when a session ends, the person turns it off, or a newer registration starts: what an older one still answers is
  // dropped. Nothing has to be undone then: the phone shows nothing before `confirm`.
  let turn = 0;
  let token: string | null = null;

  const off = async () => {
    await plugin?.disable().catch(() => {});
  };

  /** The server takes the token before the phone shows anything: on a shared phone it may still hold it for the last person. */
  async function register(
    plugin: PushPlugin,
    channelName: string,
    mine: number,
  ): Promise<"on" | "late"> {
    const got = await plugin.enable({ channelName });
    if (mine !== turn) return "late";
    token = got.token;
    await api().register(got.token);
    if (mine !== turn) return "late";
    if (!(await plugin.confirm({ token: got.token })).on) throw new Error("not registered");
    return mine === turn ? "on" : "late";
  }

  async function turnOn(channelName: string): Promise<PushView | "failed"> {
    if (!plugin) return "unavailable";
    const mine = ++turn;
    try {
      return (await register(plugin, channelName, mine)) === "on" ? "on" : "idle";
    } catch (error) {
      if (mine !== turn) return "idle";
      if ((error as { code?: string }).code === "DENIED") return "blocked";
      await off();
      return "failed";
    }
  }

  /** At every end of a session: no request, there is no session left to make it with. */
  async function end(): Promise<void> {
    turn += 1;
    token = null;
    await off();
  }

  return {
    end,
    turnOn,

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
      // Before the first await: a session that ends meanwhile, or a tap on the switch, stops this.
      const mine = turn;
      const phone = await plugin.state().catch(() => null);
      if (mine !== turn) return;
      if (!phone?.available || !phone.on || phone.permission !== "granted") return;
      // The next start tries again; what the server already holds stays.
      await register(plugin, channelName, ++turn).catch(() => {});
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
