import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { subscribeTheme, themeMode, type ThemeMode } from "@fastgo/ui";

/**
 * ESP-07 on Android: the clock and the battery are drawn over the page. Capacitor picks their colour once, from the phone's setting, so
 * they get the mode of the page at each change. Never `Default`: the plugin keeps the light or dark it stood for at that moment, and the
 * icons would stay as they are when the phone turns dark in the evening.
 */
export function followThemeOnSystemBars(): void {
  if (!Capacitor.isNativePlatform()) return;
  let last: ThemeMode | null = null;
  subscribeTheme(() => {
    const mode = themeMode();
    if (mode === last) return;
    last = mode;
    const style = mode === "dark" ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
    void SystemBars.setStyle({ style }).catch(() => undefined);
  });
}
