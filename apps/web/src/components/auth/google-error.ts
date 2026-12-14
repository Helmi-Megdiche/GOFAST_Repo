import { useTranslations } from "next-intl";
import { waitText } from "@/lib/auth/wait";
import type { GoogleSessionResult } from "@/lib/data/ports";

/**
 * The text of a Google sign-in result that ends in a message (ESP-09), from the existing `apiErrors`
 * and `auth.notices` keys. Null: not a message.
 */
export function useGoogleMessage() {
  const apiErrors = useTranslations("apiErrors");
  const notices = useTranslations("auth.notices");
  const google = useTranslations("auth.google");
  return (result: GoogleSessionResult): string | null => {
    switch (result.status) {
      case "forbidden":
        return google("forbidden");
      case "invalidCredential":
        return apiErrors("AUTH_REQUIRED");
      case "providerUnavailable":
        return apiErrors("PROVIDER_UNAVAILABLE");
      case "otherGoogleAccount":
        return apiErrors("otherGoogleAccount");
      case "termsRequired":
        return apiErrors("termsRequired");
      case "wait":
        return waitText(Math.max(0, Date.parse(result.retryAt) - Date.now()), notices);
      case "unavailable":
        return notices("unavailable");
      default:
        return null;
    }
  };
}
