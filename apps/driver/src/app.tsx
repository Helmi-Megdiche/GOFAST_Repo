import { Navigate, Route, Routes } from "react-router";
import { AndroidBack } from "@/components/android-back";
import { LocaleLayout } from "@/components/locale-layout";
import { RequireSession } from "@/components/require-session";
import { Shell } from "@/components/shell";
import { readStoredLocale } from "@/lib/locale";
import { AppearanceScreen } from "@/screens/appearance";
import { CashScreen } from "@/screens/cash";
import { ChangePinScreen } from "@/screens/change-pin";
import { CashEntryScreen } from "@/screens/cash-entry";
import { ChatScreen } from "@/screens/chat";
import { DeliveryCodeScreen } from "@/screens/delivery-code";
import { DeliveryDoneScreen } from "@/screens/delivery-done";
import { DeliveryFailedScreen } from "@/screens/delivery-failed";
import { DeliveryPhotoScreen } from "@/screens/delivery-photo";
import { DevScreen } from "@/screens/dev";
import { FirstLaunchScreen } from "@/screens/first-launch";
import { HandoverScreen } from "@/screens/handover";
import { HelpScreen } from "@/screens/help";
import { HistoryScreen } from "@/screens/history";
import { HistoryDayScreen } from "@/screens/history-day";
import { HomeScreen } from "@/screens/home";
import { MissionDetailScreen } from "@/screens/mission-detail";
import { LanguageScreen } from "@/screens/language";
import { NotFoundScreen } from "@/screens/not-found";
import { PendingScreen } from "@/screens/pending";
import { PermissionsScreen } from "@/screens/permissions";
import { PickupFailedScreen } from "@/screens/pickup-failed";
import { PlanningScreen } from "@/screens/planning";
import { ProfileScreen } from "@/screens/profile";
import { ScanScreen } from "@/screens/scan";
import { SignInScreen } from "@/screens/sign-in";
import { UnavailableScreen } from "@/screens/unavailable";

/**
 * Routes: / goes to the last chosen language (or fr); everything else lives under /:locale.
 * French slugs in every language, like apps/web (connexion, langue, missions, caisse, historique, planning, profil).
 * Public: connexion (AL01), premiere-connexion (first launch), langue (AL22), apparence (AL21), not-found. Every other screen is behind RequireSession.
 */
export function App() {
  return (
    <>
      <AndroidBack />
      <Routes>
        <Route path="/" element={<Navigate to={`/${readStoredLocale()}`} replace />} />
        <Route path="/:locale" element={<LocaleLayout />}>
          <Route path="connexion" element={<SignInScreen />} />
          <Route path="premiere-connexion" element={<FirstLaunchScreen />} />
          <Route path="langue" element={<LanguageScreen />} />
          <Route path="apparence" element={<AppearanceScreen />} />
          {/*
          Dev-only enrolment, with no SMS code (a driver uses premiere-connexion): on in `vite dev` and in a build made with VITE_FG_DEV=1 (the e2e build).
          The condition is written inline on purpose: the bundler folds `import.meta.env` here and drops the screen from a production
          build, which a call to a helper function would not allow. `pnpm check:dist` fails a bundle that still holds it.
        */}
          {import.meta.env.DEV || import.meta.env.VITE_FG_DEV === "1" ? (
            <Route path="dev" element={<DevScreen />} />
          ) : null}
          <Route element={<RequireSession />}>
            <Route element={<Shell />}>
              <Route index element={<Navigate to="missions" replace />} />
              <Route path="missions" element={<HomeScreen />} />
              <Route path="missions/:id" element={<MissionDetailScreen />} />
              <Route path="missions/:id/messages" element={<ChatScreen />} />
              <Route path="missions/:id/scan" element={<ScanScreen />} />
              <Route path="missions/:id/collecte-impossible" element={<PickupFailedScreen />} />
              <Route path="missions/:id/remise/:parcelId" element={<DeliveryCodeScreen />} />
              <Route path="missions/:id/remise/:parcelId/photo" element={<DeliveryPhotoScreen />} />
              <Route path="missions/:id/echec" element={<DeliveryFailedScreen />} />
              <Route path="missions/:id/especes" element={<CashEntryScreen />} />
              <Route path="missions/:id/termine" element={<DeliveryDoneScreen />} />
              <Route path="caisse" element={<CashScreen />} />
              <Route path="caisse/remise/:id" element={<HandoverScreen />} />
              <Route path="historique" element={<HistoryScreen />} />
              <Route path="historique/:day" element={<HistoryDayScreen />} />
              <Route path="planning" element={<PlanningScreen />} />
              <Route path="planning/indisponibilite" element={<UnavailableScreen />} />
              <Route path="en-attente" element={<PendingScreen />} />
              <Route path="autorisations" element={<PermissionsScreen />} />
              <Route path="profil" element={<ProfileScreen />} />
              <Route path="profil/code-pin" element={<ChangePinScreen />} />
              <Route path="profil/aide" element={<HelpScreen />} />
            </Route>
          </Route>
          <Route path="*" element={<NotFoundScreen />} />
        </Route>
        <Route path="*" element={<LocaleLayout />} />
      </Routes>
    </>
  );
}
