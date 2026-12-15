import { createContext, useContext } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { driverAuthPort, type DriverSession } from "@/lib/data";
import { signInRedirect } from "@/lib/guard";
import { useRestoring, useSessionChanges } from "@/lib/session-restore";
import { DarkFrame } from "@/screens/dark-frame";

const SessionContext = createContext<DriverSession | null>(null);

/** The signed-in driver. Only usable under <RequireSession>. */
export function useSession(): DriverSession {
  const session = useContext(SessionContext);
  if (session === null) throw new Error("useSession outside RequireSession");
  return session;
}

/**
 * Guard of every screen except AL01, AL22 and not-found (LIV-01): no valid session sends to AL01 with the target kept.
 * The session is read again on every render (RV-19), and when the port says it changed (a 401, a sign-out here or in another tab, RV-33).
 * While the server is asked who is signed in (app start), a loading state shows: the driver is not sent to AL01 on a guess.
 */
export function RequireSession() {
  const locale = useLocale();
  const t = useTranslations("driverApp");
  const { pathname, search } = useLocation();
  const restoring = useRestoring();
  useSessionChanges();

  const session = driverAuthPort().currentSession();
  if (session === null && restoring) {
    return (
      <DarkFrame>
        <p role="status" className="text-center text-on-inverse-muted">
          {t("loading")}
        </p>
      </DarkFrame>
    );
  }
  if (session === null) return <Navigate replace to={signInRedirect(locale, pathname, search)} />;
  return (
    <SessionContext value={session}>
      {/* A new driver on this device remounts every screen, so no state of the previous one stays (RV-17). */}
      <Outlet key={session.driverId} />
    </SessionContext>
  );
}
