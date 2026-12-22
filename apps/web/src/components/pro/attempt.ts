import { AuthRequiredError } from "@/lib/api/errors";
import { signInUrl } from "@/lib/api/unauthorized";
import type { MerchantResult } from "@/lib/data/team";

export type Attempt<T> = MerchantResult<T> | { status: "auth" } | { status: "failed" };

/**
 * One write of the merchant screens. A 401 sends the person to sign-in (the screen then shows
 * nothing new); a 5xx or a cut is "failed", and the form stays filled.
 */
export async function attempt<T>(
  locale: string,
  call: () => Promise<MerchantResult<T>>,
): Promise<Attempt<T>> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof AuthRequiredError) {
      window.location.assign(signInUrl(locale, window.location.pathname));
      return { status: "auth" };
    }
    return { status: "failed" };
  }
}
