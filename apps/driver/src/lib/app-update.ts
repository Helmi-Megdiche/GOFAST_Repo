import { useEffect, useSyncExternalStore } from "react";
import { Capacitor } from "@capacitor/core";
import { isInstalledApp } from "./installed";

/**
 * ZC2: the service worker of the web app, and how a new version reaches the phone. A new worker waits; it is asked to take over only at
 * launch, or on an idle PIN screen. No other screen may reload: a reload in service would lose a photo being taken and the iPhone's
 * permission to ring.
 */
let registration: ServiceWorkerRegistration | null = null;
let reloadPage = () => window.location.reload();
/** A controllerchange reloads only when it was asked for: the first install claims the page by itself. */
let asked = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

const update = () => void registration?.update().catch(() => {});

function activate(): void {
  const worker = registration?.waiting;
  if (!worker) return;
  asked = true;
  worker.postMessage({ type: "activate" });
}

export async function startServiceWorker(reload?: () => void): Promise<void> {
  if (Capacitor.isNativePlatform() || !import.meta.env.PROD || !navigator.serviceWorker) return;
  if (reload) reloadPage = reload;
  // Best effort: without it the browser may clear the storage when the phone runs short of room.
  if (isInstalledApp()) void navigator.storage?.persist?.().catch(() => {});
  /** The version this page came from, or null at the first visit. */
  const launchedFrom = navigator.serviceWorker.controller;
  // The browser may let a new version in minutes after it was asked: once the driver has touched the app, it is in service.
  let touched = false;
  for (const type of ["pointerdown", "keydown"])
    window.addEventListener(
      type,
      () => {
        touched = true;
        asked = false;
      },
      { capture: true },
    );
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!asked) return;
    asked = false;
    reloadPage();
  });
  try {
    registration = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
  } catch {
    return;
  }
  // A version that waited since the last time. Without a controller this is the first install, not an update.
  const { controller } = navigator.serviceWorker;
  if (launchedFrom && controller !== launchedFrom) {
    // A new version took over meanwhile: this page is of the version before and still needs its files.
    if (!touched) reloadPage();
  } else if (controller && !registration.waiting) controller.postMessage({ type: "clean" });
  else if (controller && !touched) activate();
  const follow = () => registration?.installing?.addEventListener("statechange", emit);
  follow();
  registration.addEventListener("updatefound", follow);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") update();
  });
  window.addEventListener("online", update);
  emit();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const snapshot = () =>
  registration === null ? "none" : registration.waiting ? "waiting" : "ready";

/** AL01 only: `idle` is no digit typed and nothing under way. */
export function useAppUpdate(idle: boolean): void {
  const state = useSyncExternalStore(subscribe, snapshot, () => "none" as const);
  const ready = state !== "none";
  useEffect(() => {
    if (ready) update();
  }, [ready]);
  // A digit typed, or the screen left, before the new worker took over: no reload any more.
  useEffect(() => {
    if (!idle) return;
    return () => {
      asked = false;
    };
  }, [idle]);
  useEffect(() => {
    if (idle && state === "waiting" && navigator.serviceWorker?.controller) activate();
  }, [idle, state]);
}
