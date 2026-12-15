import { Link, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Avatar, Icon } from "@fastgo/ui";
import { useSession } from "@/components/require-session";
import { driverAuthPort } from "@/lib/data";

const ROW =
  "flex min-h-16 w-full items-center gap-3 border-0 border-b border-row-line bg-surface px-4 py-2.5 text-start text-ink no-underline";

/** AL20, minimal in D0: the first name, the language row to AL22, sign out. */
export function ProfileScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { firstName } = useSession();

  return (
    <div className="flex flex-1 flex-col">
      <header className="flex min-h-24 items-center gap-4 bg-surface px-4">
        <Avatar name={firstName} tone="navy" size="lg" />
        <h1 className="text-xl font-semibold">{firstName}</h1>
      </header>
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
            className={`${ROW} cursor-pointer font-medium`}
            onClick={() => {
              const out = driverAuthPort().signOut();
              const toSignIn = () => navigate(`/${locale}/connexion`, { replace: true });
              // The mock ends at once. The API adapter tells the server first, then the driver leaves.
              if (out instanceof Promise) void out.finally(toSignIn);
              else toSignIn();
            }}
          >
            {t("profile.signOut")}
          </button>
        </li>
      </ul>
    </div>
  );
}
