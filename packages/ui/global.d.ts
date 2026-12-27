import type { Locale, Messages } from "@fastgo/i18n";

// Typed message keys and locale: t("order.address.map.help") is checked at compile time.
declare module "use-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: Messages;
  }
}
