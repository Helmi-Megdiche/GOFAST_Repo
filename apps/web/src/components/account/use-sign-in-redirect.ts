"use client";

import { useLocale } from "next-intl";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";

/**
 * A 401 on a write of a guarded page: the session is gone, sign in again and come back here (S2). True when it was
 * a 401: the page is leaving, by the guard or by this.
 */
export function useSignInRedirect() {
  const locale = useLocale();
  return (error: unknown): boolean => {
    if (!(error instanceof AuthRequiredError)) return false;
    leaveForSignInOnce(locale, window.location.pathname);
    return true;
  };
}
