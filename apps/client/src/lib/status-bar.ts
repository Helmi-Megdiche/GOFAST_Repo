import { useEffect } from "react";
import { Capacitor, SystemBars, SystemBarsStyle, SystemBarType } from "@capacitor/core";
import { subscribeTheme, themeMode } from "@fastgo/ui";

/** On a screen whose top is navy in both modes, the clock and battery are drawn light; the page's mode comes back on leaving. */
export function useStatusBarOnNavy(): void {
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const set = (style: SystemBarsStyle) =>
      void SystemBars.setStyle({ style, bar: SystemBarType.StatusBar }).catch(() => undefined);
    set(SystemBarsStyle.Dark);
    // Registered after `followThemeOnSystemBars`, so it has the last word while the screen is up.
    const stop = subscribeTheme(() => set(SystemBarsStyle.Dark));
    return () => {
      stop();
      set(themeMode() === "dark" ? SystemBarsStyle.Dark : SystemBarsStyle.Light);
    };
  }, []);
}
