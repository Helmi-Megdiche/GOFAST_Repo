import { createContext, useContext, useEffect, useReducer } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { useLocale } from "use-intl";
import { driverAuthPort, type DriverSession } from "@/lib/data";
import { signInRedirect } from "@/lib/guard";

const SessionContext = createContext<DriverSession | null>(null);

/** The signed-in driver. Only usable under <RequireSession>. */
export function useSession(): DriverSession {
  const session = useContext(SessionContext);
  if (session === null) throw new Error("useSession outside RequireSession");
  return session;
}

/**
 * Guard of every screen except AL01, AL22 and not-found (LIV-01): no valid session sends to AL01 with the target kept.
 * The session is read again on every render (RV-19), and when another tab changes the storage (sign-out there, RV-33).
 */
export function RequireSession() {
  const locale = useLocale();
  const { pathname, search } = useLocation();
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);

  const session = driverAuthPort().currentSession();
  if (session === null) return <Navigate replace to={signInRedirect(locale, pathname, search)} />;
  return (
    <SessionContext value={session}>
      {/* A new driver on this device remounts every screen, so no state of the previous one stays (RV-17). */}
      <Outlet key={session.driverId} />
    </SessionContext>
  );
}
