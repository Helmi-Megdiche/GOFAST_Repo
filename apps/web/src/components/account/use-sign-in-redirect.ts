"use client";

import { useLocale } from "next-intl";
import { AuthRequiredError } from "@/lib/api/errors";
import { signInUrl } from "@/lib/api/unauthorized";

/** A 401 on a write: the session is gone, sign in again and come back here (S2). True when it redirected. */
export function useSignInRedirect() {
  const locale = useLocale();
  return (error: unknown): boolean => {
    if (!(error instanceof AuthRequiredError)) return false;
    window.location.assign(signInUrl(locale, window.location.pathname));
    return true;
  };
}
