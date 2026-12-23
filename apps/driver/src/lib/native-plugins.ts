import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { PermissionName, PermissionStates } from "./permissions";

/** The plugins of the Android app (`android/app/src/main/java`), registered once. In a browser a call rejects. */

export type DutyPositionPlugin = {
  start(options: { title: string; body: string; intervalMs: number }): Promise<void>;
  stop(): Promise<void>;
  addListener(event: string, listener: (data: unknown) => void): Promise<PluginListenerHandle>;
};

export type PhonePermissionsPlugin = {
  check(): Promise<PermissionStates>;
  request(options: { name: PermissionName }): Promise<PermissionStates>;
  openSettings(): Promise<void>;
};

export const DutyPosition = registerPlugin<DutyPositionPlugin>("DutyPosition");
export const PhonePermissions = registerPlugin<PhonePermissionsPlugin>("PhonePermissions");
