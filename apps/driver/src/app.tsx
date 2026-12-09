import { Navigate, Route, Routes } from "react-router";
import { LocaleLayout } from "@/components/locale-layout";
import { Shell } from "@/components/shell";
import { readStoredLocale } from "@/lib/locale";
import { LanguageScreen } from "@/screens/language";
import { NotFoundScreen } from "@/screens/not-found";
import { NotYetScreen } from "@/screens/not-yet";

/**
 * Routes: / goes to the last chosen language (or fr); everything else lives under /:locale.
 * French slugs in every language, like apps/web (connexion, langue, missions, caisse, profil).
 */
export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to={`/${readStoredLocale()}`} replace />} />
      <Route path="/:locale" element={<LocaleLayout />}>
        <Route path="langue" element={<LanguageScreen />} />
        <Route element={<Shell />}>
          <Route index element={<Navigate to="missions" replace />} />
          <Route path="missions" element={<NotYetScreen />} />
          <Route path="caisse" element={<NotYetScreen />} />
        </Route>
        <Route path="*" element={<NotFoundScreen />} />
      </Route>
      <Route path="*" element={<LocaleLayout />} />
    </Routes>
  );
}
