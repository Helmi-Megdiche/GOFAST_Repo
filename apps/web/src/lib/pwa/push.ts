import { AuthRequiredError } from "../api/errors";
import type { PushPort } from "../data/ports";
import { readJson, writeJson } from "../storage";
import { installEnv, isInstalledApp } from "./standalone";

/** IP02 (FE-13, #177): web push. The browser objects come in as arguments, so tests give fakes. */

type Subscription = {
  options?: { applicationServerKey?: ArrayBuffer | null };
  toJSON(): { endpoint?: string; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
};
type Registration = {
  pushManager?: {
    getSubscription(): Promise<Subscription | null>;
    subscribe(options: {
      userVisibleOnly: boolean;
      applicationServerKey: BufferSource;
    }): Promise<Subscription>;
  };
};
type ServiceWorkers = {
  register(url: string, options?: { scope?: string }): Promise<unknown>;
  ready: PromiseLike<Registration>;
  getRegistration(scope?: string): Promise<Registration | undefined>;
};

export type PushBrowser = {
  installed: boolean;
  hasPushManager: boolean;
  serviceWorker?: ServiceWorkers;
  notification?: {
    readonly permission: NotificationPermission;
    requestPermission(): Promise<NotificationPermission>;
  };
};

export function pushBrowser(win: Window): PushBrowser {
  return {
    installed: isInstalledApp(installEnv(win)),
    hasPushManager: "PushManager" in win,
    serviceWorker: win.navigator.serviceWorker as ServiceWorkers | undefined,
    notification:
      "Notification" in win ? (win as Window & typeof globalThis).Notification : undefined,
  };
}

export type PushState =
  { kind: "unavailable" | "notInstalled" | "blocked" } | { kind: "idle" | "on"; publicKey: string };

function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const raw = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

/** True only when the browser tells the key and it is not this one. */
function otherKey(subscription: Subscription, publicKey: string): boolean {
  const used = subscription.options?.applicationServerKey;
  if (!used) return false;
  const bytes = new Uint8Array(used);
  const wanted = keyBytes(publicKey);
  return bytes.length !== wanted.length || bytes.some((byte, i) => byte !== wanted[i]);
}

/** Reads only: no permission prompt and no registration. */
async function current(browser: PushBrowser): Promise<Subscription | null> {
  const registration = await browser.serviceWorker?.getRegistration("/");
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

const supported = (browser: PushBrowser) =>
  Boolean(browser.serviceWorker && browser.notification && browser.hasPushManager);

/** Throws when the public key cannot be read. An iPhone tab has no PushManager: "install" first. */
export async function readPushState(
  browser: PushBrowser,
  port: PushPort,
  individual: boolean,
): Promise<PushState> {
  if (!individual || !port.available) return { kind: "unavailable" };
  const publicKey = await port.publicKey();
  if (!publicKey) return { kind: "unavailable" };
  if (!browser.installed) return { kind: "notInstalled" };
  if (!supported(browser)) return { kind: "unavailable" };
  const permission = browser.notification!.permission;
  if (permission === "denied") return { kind: "blocked" };
  const subscription = await current(browser);
  const on = permission === "granted" && subscription && !otherKey(subscription, publicKey);
  return { kind: on ? "on" : "idle", publicKey };
}

/** This key's subscription: the one there, or a new one in place of one made with another key. */
async function subscriptionFor(registration: Registration, publicKey: string) {
  const manager = registration.pushManager!;
  const existing = await manager.getSubscription();
  if (existing && !otherKey(existing, publicKey)) return existing;
  await existing?.unsubscribe();
  return manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(publicKey),
  });
}

function send(port: PushPort, subscription: Subscription): Promise<void> {
  const { endpoint, keys } = subscription.toJSON();
  return port.save({ endpoint: endpoint!, keys: { p256dh: keys!.p256dh!, auth: keys!.auth! } });
}

/** Moves at each turn off, so a refresh that was running never turns them on again. */
let turnOffs = 0;
/** The last choice made here was a turn off: a turn on after it stands. */
let off = false;

/**
 * Call it straight from the click: an iPhone needs the gesture, so requestPermission is the first
 * await. `alive` says the same session still runs. A 401 throws AuthRequiredError.
 */
export async function enablePush(
  browser: PushBrowser,
  port: PushPort,
  publicKey: string,
  alive: () => boolean,
): Promise<"on" | "idle" | "blocked" | "failed"> {
  const wasOff = off;
  off = false;
  try {
    const permission = await browser.notification!.requestPermission();
    if (permission !== "granted") {
      off = wasOff;
      return permission === "denied" ? "blocked" : "idle";
    }
    await browser.serviceWorker!.register("/sw.js", { scope: "/" });
    const subscription = await subscriptionFor(await browser.serviceWorker!.ready, publicKey);
    try {
      await send(port, subscription);
      // The session ended meanwhile: the next person on this phone must not get them.
      if (!alive()) throw new Error("session ended");
    } catch (error) {
      await subscription.unsubscribe().catch(() => false);
      throw error;
    }
    return "on";
  } catch (error) {
    off = wasOff;
    if (error instanceof AuthRequiredError) throw error;
    return "failed";
  }
}

/** The browser is unsubscribed even when the DELETE fails: the push service then answers 410. */
export async function disablePush(
  browser: PushBrowser,
  port: PushPort,
): Promise<"idle" | "failed"> {
  turnOffs += 1;
  off = true;
  try {
    const subscription = await current(browser);
    if (!subscription) return "idle";
    const { endpoint } = subscription.toJSON();
    if (endpoint) await port.remove(endpoint).catch(() => undefined);
    return (await subscription.unsubscribe()) ? "idle" : "failed";
  } catch {
    return "failed";
  }
}

/**
 * C01 in the installed app: posts a granted subscription again (a new server key, a row the server
 * lost). Quiet: a failure keeps what is on; only the end of the session or a turn off drops it.
 */
export async function refreshPush(
  browser: PushBrowser,
  port: PushPort,
  alive: () => boolean,
): Promise<void> {
  if (!port.available || !browser.installed || !supported(browser)) return;
  if (browser.notification!.permission !== "granted") return;
  const before = turnOffs;
  const wanted = () => alive() && turnOffs === before;
  let subscription: Subscription | null = null;
  try {
    const registration = await browser.serviceWorker!.getRegistration("/");
    if (!(await registration?.pushManager?.getSubscription())) return;
    const publicKey = await port.publicKey();
    if (!publicKey || !wanted()) return;
    // Gone meanwhile (a sign-out in another tab): never made again without a click.
    if (!(await registration!.pushManager!.getSubscription())) return;
    subscription = await subscriptionFor(registration!, publicKey);
    if (wanted()) await send(port, subscription);
  } catch {
    // Best effort: the SMS stays the channel.
  }
  if (!alive() || (off && !wanted())) await subscription?.unsubscribe().catch(() => false);
}

/** C01: invite only where activating can work and was not refused or postponed. */
export async function shouldInvite(
  browser: PushBrowser,
  port: PushPort,
  { individual, postponed }: { individual: boolean; postponed: boolean },
): Promise<boolean> {
  if (postponed || !browser.installed) return false;
  try {
    const state = await readPushState(browser, port, individual);
    return state.kind === "idle" && !(await current(browser));
  } catch {
    return false;
  }
}

/**
 * Every end of a session (lib/data/session): the next person on this phone must not get the
 * notifications. Local only (the push service then answers 410), never awaited, never throws.
 */
export async function dropPushSubscription(
  serviceWorker: Pick<ServiceWorkers, "getRegistration"> | undefined = typeof navigator ===
  "undefined"
    ? undefined
    : (navigator.serviceWorker as ServiceWorkers | undefined),
): Promise<void> {
  try {
    const registration = await serviceWorker?.getRegistration("/");
    await (await registration?.pushManager?.getSubscription())?.unsubscribe();
  } catch {
    // Nothing to do: a sign-out is never blocked.
  }
}

/** "Plus tard": no more invitation on this phone. */
const LATER_KEY = "fg.push.later.v1";
export const isPushPostponed = () => readJson(LATER_KEY) === true;
export const postponePush = () => writeJson(LATER_KEY, true);
