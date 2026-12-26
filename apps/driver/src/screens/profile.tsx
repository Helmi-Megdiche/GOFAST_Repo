import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Avatar, Button, Icon, useTheme } from "@fastgo/ui";
import { useSession } from "@/components/require-session";
import { VehicleDetails, VehicleSummary, useOwnVehicle } from "@/components/vehicle-papers";
import { driverAuthPort } from "@/lib/data";

const ROW =
  "flex min-h-16 w-full items-center gap-3 border-0 border-b border-row-line bg-surface px-4 py-2.5 text-start text-ink no-underline";

/** AL20: the first name, the vehicle and papers (ZC8), the language row to AL22, the appearance row to AL21, sign out. */
export function ProfileScreen() {
  const t = useTranslations("driverApp");
  const theme = useTranslations("theme");
  const { choice } = useTheme();
  const locale = useLocale();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { firstName } = useSession();
  const vehicle = useOwnVehicle();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  // The driver leaves only when the server confirmed the end of the session (204, or 401: already over). A lost answer, a 403 or a
  // 5xx keep the session: the cookie may still be valid, and "signed out" would be false (RV-31).
  async function signOut() {
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      const result = await driverAuthPort().signOut();
      if (result.ok) navigate(`/${locale}/connexion`, { replace: true });
      else setSignOutFailed(true);
    } catch {
      setSignOutFailed(true);
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="flex flex-1 flex-col">
      <header className="flex min-h-24 items-center gap-4 bg-surface px-4">
        <Avatar name={firstName} tone="navy" size="lg" />
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{firstName}</h1>
          <VehicleSummary load={vehicle.load} />
        </div>
      </header>
      <VehicleDetails {...vehicle} />
      <ul className="mt-2 flex flex-col">
        <li>
          <Link to={`/${locale}/langue`} state={{ from: `${pathname}${search}` }} className={ROW}>
            <span className="flex flex-1 flex-col">
              <span className="font-medium">{t("language.title")}</span>
              <span className="text-xs text-muted" lang={locale}>
                {t(`language.options.${locale}`)}
              </span>
            </span>
            <Icon name="cr" className="text-muted" />
          </Link>
        </li>
        <li>
          <Link
            to={`/${locale}/apparence`}
            state={{ from: `${pathname}${search}` }}
            className={ROW}
          >
            <span className="flex flex-1 flex-col">
              <span className="font-medium">{theme("title")}</span>
              <span className="text-xs text-muted">{theme(choice)}</span>
            </span>
            <Icon name="cr" className="text-muted" />
          </Link>
        </li>
        <li>
          <Link to={`/${locale}/autorisations`} className={ROW}>
            <span className="flex-1 font-medium">{t("permissions.link")}</span>
            <Icon name="cr" className="text-muted" />
          </Link>
        </li>
        {/* Dev builds only (same inline condition as the dev route in app.tsx): the DEV APK reaches the test-offer tool from here. */}
        {import.meta.env.DEV || import.meta.env.VITE_FG_DEV === "1" ? (
          <li>
            <Link to={`/${locale}/dev`} className={ROW}>
              <span className="flex-1 font-medium">{t("dev.title")}</span>
              <Icon name="cr" className="text-muted" />
            </Link>
          </li>
        ) : null}
        <li>
          <button
            type="button"
            className={`${ROW} cursor-pointer font-medium disabled:cursor-not-allowed disabled:opacity-50`}
            disabled={signingOut}
            onClick={() => void signOut()}
          >
            {t("profile.signOut")}
          </button>
        </li>
      </ul>
      {signOutFailed ? (
        <div className="flex flex-col gap-3 p-4">
          <Alert tone="error">{t("genericError")}</Alert>
          <Button variant="secondary" disabled={signingOut} onClick={() => void signOut()}>
            {t("retry")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
