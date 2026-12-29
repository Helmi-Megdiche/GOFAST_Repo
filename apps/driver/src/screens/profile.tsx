import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Avatar, Button, Icon, Ltr, useTheme } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import { TitleBar } from "@/components/title-bar";
import { useSession } from "@/components/require-session";
import { VehicleDetails, VehicleSummary, useOwnVehicle } from "@/components/vehicle-papers";
import { driverAuthPort } from "@/lib/data";
import type { ProfileState } from "./change-pin";

const ROW =
  "flex min-h-16 w-full items-center gap-3 border-0 border-b border-row-line bg-surface px-4 py-2.5 text-start text-ink no-underline";

/**
 * AL20: the first name, the vehicle and papers (ZC8), the call to the manager, the appearance (AL21) and language (AL22) rows, the
 * permissions, the PIN change, the help and the sign out.
 */
export function ProfileScreen() {
  const t = useTranslations("driverApp");
  const theme = useTranslations("theme");
  const { choice } = useTheme();
  const locale = useLocale();
  const navigate = useNavigate();
  const { pathname, search, state } = useLocation();
  const { firstName, managerPhone } = useSession();
  const vehicle = useOwnVehicle();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  const [pinChanged] = useState(() => (state as ProfileState | null)?.notice === "pinChanged");
  // The notice leaves the history, so a reload does not show it again.
  useEffect(() => {
    if ((state as ProfileState | null)?.notice) {
      navigate(`${pathname}${search}`, { replace: true, state: null });
    }
  }, [state, pathname, search, navigate]);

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
      <TitleBar>{t("tabs.profile")}</TitleBar>
      <header className="flex min-h-24 items-center gap-4 bg-surface px-4">
        <Avatar name={firstName} tone="navy" size="lg" />
        <div className="min-w-0">
          <h2 className="text-xl font-semibold">
            <bdi>{firstName}</bdi>
          </h2>
          <VehicleSummary load={vehicle.load} />
        </div>
      </header>
      <VehicleDetails {...vehicle} />
      {pinChanged ? (
        <Alert tone="success" className="mx-4 mt-3">
          {t("profile.pinChanged")}
        </Alert>
      ) : null}
      <ul className="mt-2 flex flex-col">
        {managerPhone === null ? null : (
          <li>
            <a href={`tel:${managerPhone}`} className={ROW}>
              <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill">
                <Icon name="phone" />
              </span>
              <span className="flex flex-1 flex-col">
                <span className="font-medium">{t("profile.callManager")}</span>
                <span className="text-xs text-muted">
                  <Ltr>{formatPhone(managerPhone)}</Ltr>
                </span>
              </span>
            </a>
          </li>
        )}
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
          <Link to={`/${locale}/autorisations`} className={ROW}>
            <span className="flex-1 font-medium">{t("permissions.link")}</span>
            <Icon name="cr" className="text-muted" />
          </Link>
        </li>
        <li>
          <Link to={`/${locale}/profil/code-pin`} className={ROW}>
            <span className="flex-1 font-medium">{t("profile.changePin")}</span>
            <Icon name="cr" className="text-muted" />
          </Link>
        </li>
        <li>
          <Link to={`/${locale}/profil/aide`} className={ROW}>
            <span className="flex-1 font-medium">{t("profile.help")}</span>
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
