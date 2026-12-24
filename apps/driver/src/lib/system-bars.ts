import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { subscribeTheme, themeChoice, type ThemeChoice } from "@fastgo/ui";

const STYLE: Record<ThemeChoice, SystemBarsStyle> = {
  auto: SystemBarsStyle.Default,
  light: SystemBarsStyle.Light,
  dark: SystemBarsStyle.Dark,
};

/**
 * ESP-07 on Android: the clock and the battery are drawn over the page. Capacitor picks their colour from the phone's setting, so a
 * choice made in the app (AL21) must reach them.
 */
export function followThemeOnSystemBars(): void {
  if (!Capacitor.isNativePlatform()) return;
  let last: ThemeChoice = "auto";
  subscribeTheme(() => {
    const choice = themeChoice();
    if (choice === last) return;
    last = choice;
    void SystemBars.setStyle({ style: STYLE[choice] }).catch(() => undefined);
  });
}
