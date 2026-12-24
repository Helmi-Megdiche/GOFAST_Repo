import { Navigate, Outlet, useLocation } from "react-router";
import { useLocale } from "use-intl";
import { signInUrl } from "@/lib/api/unauthorized";
import { useSession } from "@/lib/data/use-session";
import { Splash } from "~/components/splash";

/** The layout of the screens that need a signed-in person: sign-in, then back here. */
export function SignedIn() {
  const session = useSession();
  const locale = useLocale();
  const { pathname, search } = useLocation();
  if (session === undefined) return <Splash />;
  if (session === null) return <Navigate to={signInUrl(locale, pathname + search)} replace />;
  return <Outlet />;
}
