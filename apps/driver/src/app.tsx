import { Navigate, Route, Routes } from "react-router";
import { LocaleLayout } from "@/components/locale-layout";
import { RequireSession } from "@/components/require-session";
import { Shell } from "@/components/shell";
import { isDevEnabled } from "@/lib/dev";
import { readStoredLocale } from "@/lib/locale";
import { DevScreen } from "@/screens/dev";
import { HomeScreen } from "@/screens/home";
import { LanguageScreen } from "@/screens/language";
import { NotFoundScreen } from "@/screens/not-found";
import { NotYetScreen } from "@/screens/not-yet";
import { ProfileScreen } from "@/screens/profile";
import { SignInScreen } from "@/screens/sign-in";

/**
 * Routes: / goes to the last chosen language (or fr); everything else lives under /:locale.
 * French slugs in every language, like apps/web (connexion, langue, missions, caisse, profil).
 * Public: connexion (AL01), langue (AL22), not-found. Every other screen is behind RequireSession.
 */
export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to={`/${readStoredLocale()}`} replace />} />
      <Route path="/:locale" element={<LocaleLayout />}>
        <Route path="connexion" element={<SignInScreen />} />
        <Route path="langue" element={<LanguageScreen />} />
        {isDevEnabled() ? <Route path="dev" element={<DevScreen />} /> : null}
        <Route element={<RequireSession />}>
          <Route element={<Shell />}>
            <Route index element={<Navigate to="missions" replace />} />
            <Route path="missions" element={<HomeScreen />} />
            <Route path="caisse" element={<NotYetScreen />} />
            <Route path="profil" element={<ProfileScreen />} />
          </Route>
        </Route>
        <Route path="*" element={<NotFoundScreen />} />
      </Route>
      <Route path="*" element={<LocaleLayout />} />
    </Routes>
  );
}
