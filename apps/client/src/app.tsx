import { Navigate, Route, Routes } from "react-router";
import { getSession } from "@/lib/data/session";
import { AndroidBack } from "~/components/android-back";
import { LocaleLayout } from "~/components/locale-layout";
import { PerAccount } from "~/components/page";
import { SignedIn } from "~/components/signed-in";
import { TabShell } from "~/components/tab-shell";
import { readStoredLocale, wasWelcomed } from "~/lib/locale";
import { AccountScreen } from "~/screens/account";
import { AddressBookScreen } from "~/screens/address-book";
import { AppearanceScreen } from "~/screens/appearance";
import { ClaimNewScreen, ClaimScreen } from "~/screens/claim";
import { ContactScreen } from "~/screens/contact";
import { HelpScreen } from "~/screens/help";
import { HomeScreen } from "~/screens/home";
import { InvoiceScreen, InvoicesScreen } from "~/screens/invoices";
import { LanguageScreen } from "~/screens/language";
import { LegalScreen } from "~/screens/legal";
import { NotFoundScreen } from "~/screens/not-found";
import { NotificationsScreen } from "~/screens/notifications";
import { OrderIndex, OrderLayout, OrderScreen } from "~/screens/order";
import { OrderDetailScreen } from "~/screens/order-detail";
import { OrderRatingScreen } from "~/screens/order-rating";
import { OrdersScreen } from "~/screens/orders";
import { RecurringNewScreen, RecurringScreen } from "~/screens/recurring";
import { SignInScreen } from "~/screens/sign-in";
import { WelcomeScreen } from "~/screens/welcome";

/** The website's paths under /commander. */
const ORDER_SCREENS = [
  ["expediteur", "sender"],
  ["destinataire", "recipient"],
  ["colis", "parcel"],
  ["service", "service"],
  ["verification", "review"],
  ["code", "code"],
  ["hors-zone", "outOfZone"],
  ["confirmation", "confirmation"],
] as const;

/** `/`: the welcome screen at the first launch, then home, in the last chosen language. */
function Start() {
  const locale = readStoredLocale();
  const first = !wasWelcomed() && getSession() === null;
  return <Navigate to={first ? `/${locale}/bienvenue` : `/${locale}`} replace />;
}

/**
 * The app keeps the website's paths (`/fr/compte`, `/fr/connexion`), so the links of its screens work. `ready`: the session has
 * been read; until then every path shows the splash.
 */
export function App({ ready }: { ready: boolean }) {
  return (
    <>
      <AndroidBack />
      <Routes>
        {ready ? <Route path="/" element={<Start />} /> : null}
        <Route path="/:locale" element={<LocaleLayout ready={ready} />}>
          <Route element={<TabShell />}>
            <Route index element={<HomeScreen />} />
            <Route path="compte" element={<AccountScreen />} />
            <Route path="compte/factures" element={<InvoicesScreen />} />
            <Route element={<SignedIn />}>
              <Route path="compte/commandes" element={<OrdersScreen />} />
            </Route>
          </Route>
          <Route element={<SignedIn />}>
            <Route path="compte/commandes/:code" element={<OrderDetailScreen />} />
            <Route path="compte/commandes/:code/noter" element={<OrderRatingScreen />} />
            <Route path="compte/notifications" element={<NotificationsScreen />} />
            <Route path="commander" element={<OrderLayout />}>
              <Route index element={<OrderIndex />} />
              {ORDER_SCREENS.map(([path, screen]) => (
                // Keyed: each screen mounts its own heading, which then takes the focus.
                <Route
                  key={path}
                  path={path}
                  element={<OrderScreen key={path} screen={screen} />}
                />
              ))}
            </Route>
          </Route>
          <Route path="bienvenue" element={<WelcomeScreen />} />
          <Route path="connexion" element={<SignInScreen />} />
          <Route path="compte/apparence" element={<AppearanceScreen />} />
          <Route path="compte/langue" element={<LanguageScreen />} />
          <Route path="legal/:doc" element={<LegalScreen />} />
          <Route path="compte/reclamations" element={<HelpScreen />} />
          <Route path="aide" element={<HelpScreen />} />
          <Route path="contact" element={<ContactScreen />} />
          <Route element={<SignedIn />}>
            <Route element={<PerAccount />}>
              <Route path="compte/factures/:number" element={<InvoiceScreen />} />
              <Route path="compte/adresses" element={<AddressBookScreen />} />
              <Route path="compte/commandes/recurrentes" element={<RecurringScreen />} />
              <Route
                path="compte/commandes/recurrentes/nouvelle"
                element={<RecurringNewScreen />}
              />
              <Route path="compte/reclamations/nouvelle" element={<ClaimNewScreen />} />
              <Route path="compte/reclamations/:ref" element={<ClaimScreen />} />
            </Route>
          </Route>
          <Route path="*" element={<NotFoundScreen />} />
        </Route>
        <Route path="*" element={<LocaleLayout ready={ready} />} />
      </Routes>
    </>
  );
}
