import type { Locale, Messages } from "@fastgo/i18n";

// Typed message keys and locale: t("driverApp.tabs.missions") is checked at compile time.
declare module "use-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: Messages;
  }
}
